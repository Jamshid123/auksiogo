import { Injectable, NotFoundException } from '@nestjs/common'
import type { Category, Lot, Prisma } from '@prisma/client'
import { type Attributes, type CategoryField, RULES, snapshotAttributes } from '@auksion/shared'
import { Clock } from '../../common/clock'
import { PrismaService } from '../../prisma/prisma.service'
import { RelistService } from '../fulfillment/relist.service'
import { RemindersService } from '../reminders/reminders.service'
import { RefundsService } from '../payments/refunds.service'
import { AuditService } from '../staff/audit.service'
import { conflict, unprocessable } from './admin.schemas'

const MIN_DURATION_MIN = 5
const MAX_DURATION_MIN = 14 * 24 * 60

/** Взнос за допуск по умолчанию (решение заказчика: 12 000 сум, меняется для лота). */
/** Допуск бесплатный (решение 18.11.2026): поле оставлено для старых лотов, у новых — 0. */
export const DEFAULT_FEE = 0n

export type LotInput = {
  title?: string
  description?: string
  inspection?: Prisma.InputJsonValue
  startPrice?: bigint
  step?: bigint
  opensAt?: Date
  closesAt?: Date
  maxParticipants?: number | null
  minParticipants?: number | null
  bidTimeoutSec?: number | null
}
type Actor = { staffId: string; ip: string | null }
type LotFull = Lot & {
  category: Pick<Category, 'slug' | 'nameRu'>
  relistOf?: { obligations: { expiredReason: string | null }[] } | null
  _count?: { admissions: number }
}
/** Повторные торги: товар не забрали после оплаты 10% — перед публикацией нужна повторная проверка. */
const needsRelistCheck = (l: LotFull) =>
  Boolean(l.relistOf?.obligations.some((o) => o.expiredReason === 'PICKUP_MISSED'))

export const lotDto = (l: LotFull) => ({
  id: l.id,
  status: l.status,
  title: l.title,
  description: l.description,
  condition: l.condition,
  categoryId: l.categoryId,
  category: l.category.slug,
  categoryName: l.category.nameRu,
  productId: l.productId,
  startPrice: l.startPrice.toString(),
  step: l.step.toString(),
  fee: l.fee.toString(),
  currentPrice: l.currentPrice?.toString() ?? null,
  admittedCount: l.admittedCount,
  lastSeq: l.lastSeq,
  inspection: l.inspection,
  attributes: l.attributes,
  opensAt: l.opensAt.toISOString(),
  closesAt: l.closesAt.toISOString(),
  maxParticipants: l.maxParticipants,
  minParticipants: l.minParticipants,
  bidTimeoutSec: l.bidTimeoutSec,
  createdAt: l.createdAt.toISOString(),
  // повторные торги (решение 16.11.2026): откуда, сколько перенесённых, нужна ли перепроверка товара
  relistOfId: l.relistOfId,
  carriedCount: l._count?.admissions ?? 0,
  needsRelistCheck: needsRelistCheck(l),
  relistCheckedAt: l.relistCheckedAt?.toISOString() ?? null,
})
const include = {
  category: { select: { slug: true, nameRu: true } },
  relistOf: { select: { obligations: { select: { expiredReason: true } } } },
  _count: { select: { admissions: { where: { carriedFromLotId: { not: null } } } } },
} as const

/**
 * Лоты в админке. Правила: шаг ≥ минимального (ТЗ), старт не ниже себестоимости (решение 13.11.2026),
 * торги в любой день и время, длительность 5 минут…14 дней, минимум участников не больше максимума
 * (решение 14.11.2026); после открытия торгов лот не меняется (ТЗ «Защита от подмены»).
 */
@Injectable()
export class AdminLotsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly refunds: RefundsService,
    private readonly clock: Clock,
    private readonly relist: RelistService,
    private readonly reminders: RemindersService
  ) {}

  async list(status?: Lot['status']) {
    const lots = await this.prisma.lot.findMany({
      where: status ? { status } : {},
      include,
      orderBy: { opensAt: 'desc' },
      take: 300,
    })
    return lots.map(lotDto)
  }

  async one(id: string) {
    const l = await this.prisma.lot.findUnique({ where: { id }, include })
    if (!l) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Лот не найден' })
    return lotDto(l)
  }

  async create(
    productId: string,
    input: Required<Pick<LotInput, 'startPrice' | 'step' | 'opensAt' | 'closesAt'>> & LotInput,
    actor: Actor
  ) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { category: { select: { fields: true } } },
    })
    if (!product) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Товар не найден' })
    const values = { ...input }
    this.validate(values, product.costPrice)
    const lot = await this.prisma.$transaction(async (tx) => {
      // товар — только в один активный лот (условное обновление защищает от гонки)
      const taken = await tx.product.updateMany({
        where: { id: productId, status: 'AVAILABLE' },
        data: { status: 'IN_LOT' },
      })
      if (taken.count === 0) throw conflict('PRODUCT_NOT_AVAILABLE', 'Товар уже в лоте или недоступен')
      const l = await tx.lot.create({
        data: {
          productId,
          categoryId: product.categoryId,
          title: values.title ?? product.title,
          description: values.description ?? product.description,
          condition: product.condition,
          inspection: values.inspection ?? (product.inspection as Prisma.InputJsonValue),
          // снимок полей категории со значениями товара: правка шаблона не меняет лот (решение 18.11.2026)
          attributes: snapshotAttributes(
            (product.category.fields ?? []) as CategoryField[],
            (product.attributes ?? {}) as Attributes
          ) as unknown as Prisma.InputJsonValue,
          startPrice: values.startPrice,
          step: values.step,
          fee: DEFAULT_FEE,
          opensAt: values.opensAt,
          closesAt: values.closesAt,
          maxParticipants: values.maxParticipants ?? null,
          minParticipants: values.minParticipants ?? null,
          bidTimeoutSec: values.bidTimeoutSec ?? null,
          status: 'DRAFT',
        },
        include,
      })
      await this.audit.log(
        {
          actorType: 'staff',
          actorId: actor.staffId,
          action: 'lot.created',
          entityType: 'lot',
          entityId: l.id,
          ip: actor.ip,
          meta: { productId },
        },
        tx
      )
      return l
    })
    return lotDto(lot)
  }

  async update(id: string, input: LotInput, actor: Actor) {
    const lot = await this.prisma.$transaction(async (tx) => {
      const l = await this.lockEditable(tx, id)
      const product = l.productId ? await tx.product.findUnique({ where: { id: l.productId } }) : null
      this.validate(
        {
          startPrice: input.startPrice ?? l.startPrice,
          step: input.step ?? l.step,
          opensAt: input.opensAt ?? l.opensAt,
          closesAt: input.closesAt ?? l.closesAt,
          maxParticipants: input.maxParticipants !== undefined ? input.maxParticipants : l.maxParticipants,
          minParticipants: input.minParticipants !== undefined ? input.minParticipants : l.minParticipants,
        },
        product?.costPrice ?? null
      )
      const updated = await tx.lot.update({ where: { id }, data: input, include })
      // напоминания «о начале» считаются от opensAt — при переносе пересчитываем (иначе придут не вовремя)
      if (input.opensAt && input.opensAt.getTime() !== l.opensAt.getTime()) {
        await this.reminders.rescheduleForLot(tx, id, input.opensAt)
      }
      await this.audit.log(
        {
          actorType: 'staff',
          actorId: actor.staffId,
          action: 'lot.updated',
          entityType: 'lot',
          entityId: id,
          ip: actor.ip,
          meta: { fields: Object.keys(input) },
        },
        tx
      )
      return updated
    })
    return lotDto(lot)
  }

  async publish(id: string, actor: Actor, opts: { inspectionConfirmed?: boolean } = {}) {
    const lot = await this.prisma.$transaction(async (tx) => {
      const l = await this.lock(tx, id)
      if (l.status !== 'DRAFT') throw conflict('NOT_DRAFT', 'Опубликовать можно только черновик')
      const now = this.clock.now()
      if (l.opensAt <= now) throw unprocessable('LOT_IN_PAST', 'Время начала уже прошло — измените время')
      let relistCheckedAt: Date | undefined
      if (l.relistOfId) {
        // Повторные торги (решение 16.11.2026): участники должны успеть узнать — не позже чем за 24 ч до начала
        if (l.opensAt.getTime() - now.getTime() < RULES.RELIST_MIN_NOTICE_H * 3_600_000) {
          throw unprocessable(
            'RELIST_TOO_SOON',
            `Повторные торги публикуются не позже чем за ${RULES.RELIST_MIN_NOTICE_H} часа до начала — перенесите время`
          )
        }
        const full = await tx.lot.findUniqueOrThrow({ where: { id }, include })
        if (needsRelistCheck(full)) {
          if (!opts.inspectionConfirmed) {
            throw unprocessable('RELIST_CHECK_REQUIRED', 'Товар не забрали — подтвердите, что он перепроверен')
          }
          relistCheckedAt = now
        }
      }
      const updated = await tx.lot.update({
        where: { id },
        data: { status: 'SCHEDULED', ...(relistCheckedAt && { relistCheckedAt }) },
        include,
      })
      const invited = l.relistOfId ? await this.relist.inviteOnPublish(tx, id) : 0
      await this.audit.log(
        {
          actorType: 'staff',
          actorId: actor.staffId,
          action: 'lot.published',
          entityType: 'lot',
          entityId: id,
          ip: actor.ip,
          ...(l.relistOfId && { meta: { relist: true, invited, inspectionConfirmed: Boolean(relistCheckedAt) } }),
        },
        tx
      )
      return updated
    })
    return lotDto(lot)
  }

  /** Отмена до начала торгов: всем участникам — возврат 100%, товар снова на складе. Причина обязательна. */
  async cancel(id: string, reason: string, actor: Actor) {
    const { lot, orderIds } = await this.prisma.$transaction(async (tx) => {
      const l = await this.lock(tx, id)
      if (!['DRAFT', 'SCHEDULED'].includes(l.status) || l.opensAt <= this.clock.now()) {
        throw conflict('LOT_LOCKED', 'Торги уже начались — отменить лот нельзя')
      }
      const orderIds = await this.refunds.revokeAdmissionsInTx(tx, id)
      const updated = await tx.lot.update({
        where: { id },
        data: { status: 'CANCELLED', closedAt: this.clock.now() },
        include,
      })
      if (l.productId) await tx.product.update({ where: { id: l.productId }, data: { status: 'AVAILABLE' } })
      await tx.outboxEvent.create({
        data: { type: 'lot.cancelled', aggregateId: id, payload: { lotId: id, refunds: orderIds.length } },
      })
      await this.audit.log(
        {
          actorType: 'staff',
          actorId: actor.staffId,
          action: 'lot.cancelled',
          entityType: 'lot',
          entityId: id,
          reason,
          ip: actor.ip,
          meta: { refunds: orderIds.length },
        },
        tx
      )
      return { lot: updated, orderIds }
    })
    const refunded = await this.refunds.settle(orderIds)
    return { ...lotDto(lot), refunded, refundPending: orderIds.length - refunded }
  }

  private validate(
    v: Required<Pick<LotInput, 'startPrice' | 'step' | 'opensAt' | 'closesAt'>> &
      Pick<LotInput, 'maxParticipants' | 'minParticipants'>,
    costPrice: bigint | null
  ) {
    if (v.step < RULES.MIN_STEP_SUM) throw unprocessable('STEP_TOO_SMALL', `Шаг — не меньше ${RULES.MIN_STEP_SUM} сум`)
    if (costPrice !== null && v.startPrice < costPrice) {
      throw unprocessable('START_BELOW_COST', 'Стартовая цена ниже себестоимости товара')
    }
    if (v.opensAt <= this.clock.now()) throw unprocessable('LOT_IN_PAST', 'Время начала уже прошло')
    const minutes = (v.closesAt.getTime() - v.opensAt.getTime()) / 60_000
    if (minutes < MIN_DURATION_MIN || minutes > MAX_DURATION_MIN) {
      throw unprocessable('BAD_DURATION', 'Продолжительность торгов — от 5 минут до 14 дней')
    }
    const { minParticipants: min, maxParticipants: max } = v
    if (min != null && max != null && min > max) {
      throw unprocessable('BAD_PARTICIPANTS', 'Минимум участников не может быть больше максимума')
    }
  }

  private async lock(tx: Prisma.TransactionClient, id: string): Promise<Lot> {
    await tx.$queryRaw`SELECT id FROM "Lot" WHERE id = ${id}::uuid FOR UPDATE`
    const l = await tx.lot.findUnique({ where: { id } })
    if (!l) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Лот не найден' })
    return l
  }

  private async lockEditable(tx: Prisma.TransactionClient, id: string): Promise<Lot> {
    const l = await this.lock(tx, id)
    const beforeOpen = l.opensAt > this.clock.now()
    // черновик сам не открывается — его можно править и с прошедшим временем (например, повторные торги)
    if (l.status === 'DRAFT') return l
    if (l.status === 'SCHEDULED' && beforeOpen) {
      if (l.admittedCount > 0) {
        throw conflict('LOT_HAS_PARTICIPANTS', 'У лота уже есть участники — сначала отмените их допуски с возвратом')
      }
      return l
    }
    throw conflict('LOT_LOCKED', 'После открытия торгов лот не меняется')
  }
}

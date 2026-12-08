import { In, IsNull, Not, Repository } from 'typeorm';
import { BITRIX_FIELDS } from '../../bitrix/deal/bitrix-deal.type';
import { BitrixDealEntity } from '../../bitrix/entity/bitrix-deal.entity';
import { YandexFleetService } from '../common/yandex-fleet.service';
import { BitrixService } from '../../bitrix/bitrix.service';
import { YandexFleetProfileEntity } from './yandex-fleet-profile.entity';
import { DriverWorkStatus } from '../common/yandex-fleet-common.type';
import { YandexFleetDriverProfileItem } from './yandex-fleet-profile.type';
import { calculateDriverHash } from './yandex-fleet-profile.utils';
import { getBitrixCategory } from '../../bitrix/bitrix.utils';
import { YandexFleetOrderService } from '../order/yandex-fleet-order.service';
import { YandexFleetOrderEntity } from '../order/yandex-fleet-order.entity';
import { YandexFleetParkEntity } from '../park/yandex-fleet-park.entity';
import {
  YandexFleetSyncStateEntity,
  YandexFleetSyncStatus,
  YandexFleetSyncType,
} from '../entity/yandex-fleet-sync-state.entity';
import { BitrixSheetExportService } from '../../bitrix/bitrix-sheet-export.service';
import { OrderStatus } from '../order/yandex-fleet-order.type';
import { YandexFleetProfileBitrixMapper } from './yandex-fleet-profile-bitrix.mapper';
import { applyBalanceToProfile } from './yandex-fleet-profile-balance.utils';
import { YandexMailService } from '../../yandex-mail/yandex-mail.service';
import {
  isYandexFootPlaceholder,
  mapVehicleTypeName,
} from '../vehicle/yandex-fleet-vehicle-bitrix.utils';
import { YandexFleetVehicleData } from '../vehicle/yandex-fleet-vehicle.type';

export class YandexFleetProfileService {
  private readonly bitrixMapper: YandexFleetProfileBitrixMapper;

  private hasValidBitrixLinks(profile: YandexFleetProfileEntity | null): boolean {
    return Boolean(
      profile &&
      profile.bitrixContactId &&
      profile.bitrixContactId !== '0' &&
      profile.bitrixDealId &&
      profile.bitrixDealId !== '0',
    );
  }

  constructor(
    private yandexService: YandexFleetService,
    private bitrixService: BitrixService,
    private yandexFleetOrderService: YandexFleetOrderService,
    bitrixSheetExportService: BitrixSheetExportService,
    private yandexFleetProfileRepository: Repository<YandexFleetProfileEntity>,
    private yandexFleetOrderRepository: Repository<YandexFleetOrderEntity>,
    private syncStateRepository: Repository<YandexFleetSyncStateEntity>,
    yandexMailService: YandexMailService,
    private bitrixDealRepository: Repository<BitrixDealEntity>,
  ) {
    this.bitrixMapper = new YandexFleetProfileBitrixMapper(
      bitrixService,
      bitrixSheetExportService,
      yandexFleetProfileRepository,
      yandexMailService,
    );
  }

  private async getRelatedProfileIds(parkId: string, profileId: string): Promise<string[]> {
    const predecessors = await this.yandexFleetProfileRepository.find({
      where: { parkId, supersededByProfileId: profileId },
      select: ['yandexProfileId'],
    });
    return [profileId, ...predecessors.map((p) => p.yandexProfileId)];
  }

  private async loadCompleteOrdersForStages(
    parkId: string,
    profileIds: string[],
  ): Promise<{ lastOrders: YandexFleetOrderEntity[]; completeCount: number }> {
    const [lastOrders, completeCount] = await Promise.all([
      this.yandexFleetOrderRepository.find({
        where: {
          profileId: In(profileIds),
          parkId,
          status: OrderStatus.Complete,
        },
        order: { bookedAt: 'DESC' },
        take: 30,
      }),
      this.yandexFleetOrderRepository.count({
        where: {
          profileId: In(profileIds),
          parkId,
          status: OrderStatus.Complete,
        },
      }),
    ]);

    return { lastOrders, completeCount };
  }

  private async resolveFirstOrderDate(
    parkId: string,
    profileIds: string[],
    existing: Date | null | undefined,
  ): Promise<Date | null> {
    if (existing) return existing;

    const oldest = await this.yandexFleetOrderRepository.findOne({
      where: {
        profileId: In(profileIds),
        parkId,
        status: OrderStatus.Complete,
      },
      order: { bookedAt: 'ASC' },
    });

    return oldest?.bookedAt ?? null;
  }

  async syncProfiles(park: YandexFleetParkEntity, newOnly: boolean): Promise<void> {
    const syncType = newOnly
      ? YandexFleetSyncType.ProfilesNew
      : YandexFleetSyncType.ProfilesExisting;

    console.log(
      `[YandexFleetProfileService] Запуск синхронизации ${newOnly ? 'новых' : 'всех'} профилей: ${park.name}`,
    );

    const ordersState = await this.syncStateRepository.findOne({
      where: { parkId: park.id, syncType: YandexFleetSyncType.Orders },
    });
    if (!ordersState?.lastSyncedTo) {
      console.log(
        `[YandexFleetProfileService] Пропуск синхронизации профилей ${park.name}: заказы ещё не синхронизированы.`,
      );
      return;
    }

    const startedAt = new Date();
    const bufferOverlap = 30 * 60 * 1000;

    let state = await this.syncStateRepository.findOne({
      where: { parkId: park.id, syncType },
    });

    const fallback = new Date('2025-01-01T00:00:00Z');

    let from: Date;

    if (newOnly) {
      const existingState = await this.syncStateRepository.findOne({
        where: { parkId: park.id, syncType: YandexFleetSyncType.ProfilesExisting },
      });

      if (!existingState?.lastSyncedTo) {
        console.log(
          `[YandexFleetProfileService] Пропуск ${park.name}: existing синхронизация ещё не завершалась.`,
        );
        return;
      }

      const referenceDate = state?.lastSyncedTo ?? existingState.lastSyncedTo;
      from = new Date(referenceDate.getTime() - bufferOverlap);
    } else {
      from = state?.lastSyncedTo
        ? new Date(state.lastSyncedTo.getTime() - bufferOverlap)
        : fallback;
    }

    state = await this.syncStateRepository.save({
      ...(state ?? {}),
      parkId: park.id,
      syncType,
      status: YandexFleetSyncStatus.Running,
      lastRunAt: startedAt,
    });

    try {
      let offset = 0;
      const limit = newOnly ? 100 : 25;
      let total = 1;

      while (offset < total) {
        const response = await this.yandexService.getProfiles(park, limit, offset, from);
        total = response.total;
        const drivers = response.driver_profiles || [];

        if (drivers.length === 0) break;

        console.log(
          `[YandexFleetProfileService] Обработка пачки: ${offset + 1} - ${offset + drivers.length} из ${total}...`,
        );

        for (const driver of drivers) {
          try {
            await this.processYandexProfile(park, driver, newOnly);
          } catch (error) {
            console.error(
              `[YandexFleetProfileService] Ошибка обработки водителя ${driver.driver_profile.id}:`,
              error,
            );
          }
        }

        offset += limit;
      }

      await this.syncStateRepository.save({
        ...state,
        lastSyncedTo: startedAt,
        status: YandexFleetSyncStatus.Idle,
        lastError: null,
        retryCount: 0,
      });

      console.log(
        `[YandexFleetProfileService] Синхронизация ${newOnly ? 'новых' : 'всех'} профилей ${park.name} завершена.`,
      );
    } catch (error) {
      await this.syncStateRepository.save({
        ...state,
        status: YandexFleetSyncStatus.Failed,
        lastError: error instanceof Error ? error.message : String(error),
        retryCount: (state.retryCount ?? 0) + 1,
      });

      console.error(
        `[YandexFleetProfileService] Ошибка синхронизации ${newOnly ? 'новых' : 'всех'} профилей ${park.name}:`,
        error,
      );
    }
  }

  async syncProfileStages(park: YandexFleetParkEntity): Promise<void> {
    console.log(`[YandexFleetProfileService] Запуск синхронизации стадий: ${park.name}`);

    const category = getBitrixCategory(park.type);
    const stagesToSkip: string[] = [
      category.Duplicates,
      category.Refusal,
      category.SpamAdvertisingIlliquid,
      category.Pause,
      category.Archive,
    ];

    const BATCH_SIZE = 200;
    let offset = 0;
    let updated = 0;

    try {
      while (true) {
        const profiles = await this.yandexFleetProfileRepository.find({
          where: {
            parkId: park.id,
            bitrixStageId: Not(In(stagesToSkip)),
            supersededByProfileId: IsNull(),
          },
          order: { yandexProfileId: 'ASC' },
          take: BATCH_SIZE,
          skip: offset,
        });

        if (profiles.length === 0) break;

        for (const profile of profiles) {
          try {
            if (!this.hasValidBitrixLinks(profile)) {
              console.log(
                `[YandexFleetProfileService] Пропуск stage sync для ${String(profile.yandexProfileId)}: профиль ещё не привязан к Bitrix.`,
              );
              continue;
            }

            const relatedIds = await this.getRelatedProfileIds(park.id, profile.yandexProfileId);
            const { lastOrders, completeCount } = await this.loadCompleteOrdersForStages(
              park.id,
              relatedIds,
            );

            const nextStage = this.yandexFleetOrderService.resolveNextStage(
              park,
              lastOrders,
              profile.hiredAt ?? profile.fleetCreatedAt,
              completeCount,
            );

            if (
              lastOrders.length > 0 &&
              profile.lastOrderDate?.getTime() !== lastOrders[0].bookedAt.getTime()
            ) {
              profile.lastOrderDate = lastOrders[0].bookedAt;
              await this.yandexFleetProfileRepository.save(profile);
            }

            if (!nextStage || nextStage === profile.bitrixStageId) continue;

            profile.bitrixStageId = nextStage;
            profile.dataHash = '';
            await this.yandexFleetProfileRepository.save(profile);

            await this.bitrixService.updateDeal(profile.bitrixDealId, {
              STAGE_ID: nextStage,
            });

            updated++;
          } catch (error) {
            console.error(
              `[YandexFleetProfileService] Ошибка обновления стадии для ${profile.yandexProfileId}:`,
              error,
            );
          }
        }

        offset += BATCH_SIZE;
      }

      console.log(
        `[YandexFleetProfileService] Синхронизация стадий ${park.name} завершена. Обновлено: ${updated}.`,
      );
    } catch (error) {
      console.error(`[YandexFleetProfileService] Ошибка синхронизации стадий ${park.name}:`, error);
    }
  }

  async processYandexProfile(
    park: YandexFleetParkEntity,
    driver: YandexFleetDriverProfileItem,
    newOnly: boolean,
  ): Promise<void> {
    let localState = await this.yandexFleetProfileRepository.findOneBy({
      yandexProfileId: driver.driver_profile.id,
    });

    if (newOnly && localState) return;

    if (localState?.supersededByProfileId) {
      await this.syncSupersededProfileLocally(park, driver, localState);
      return;
    }

    const category = getBitrixCategory(park.type);
    const stagesToSkip: readonly string[] = [
      category.Duplicates,
      category.Refusal,
      category.SpamAdvertisingIlliquid,
    ];
    if (localState && stagesToSkip.includes(localState.bitrixStageId)) return;

    let driverCar = undefined;
    if (driver.car?.id) {
      driverCar = await this.yandexService.getCar(park, driver.car.id);
    }

    const driverProfile = await this.yandexService.getProfile(park, driver.driver_profile.id);

    if ((driverProfile.person.driver_license.country as string) === 'vnm') {
      driverProfile.person.driver_license.country = undefined;
    }

    let existingContactId: number | undefined;
    let needsRelink = false;

    if (!localState || !this.hasValidBitrixLinks(localState)) {
      if (localState) {
        await this.yandexFleetProfileRepository.remove(localState);
        localState = null;
      }
      needsRelink = true;
    } else {
      const linkedState: YandexFleetProfileEntity = localState;
      const contact = await this.bitrixService.getContact(linkedState.bitrixContactId);

      if (!contact) {
        await this.yandexFleetProfileRepository.remove(linkedState);
        localState = null;
        needsRelink = true;
      } else {
        const deals = await this.bitrixService.getDealsByContact(linkedState.bitrixContactId);
        const dealExists = deals.some((d) => String(d.ID) === linkedState.bitrixDealId);

        if (!dealExists) {
          await this.yandexFleetProfileRepository.remove(linkedState);
          localState = null;
          needsRelink = true;
        }
      }
    }

    if (needsRelink) {
      const result = await this.bitrixMapper.findAndLinkExistingBitrixProfile(
        park,
        driver,
        driverProfile,
        driverCar,
      );

      if (result.kind === 'linked') {
        localState = result.state;
        localState.dataHash = '';
      } else if (result.kind === 'contact-only') {
        existingContactId = result.contactId;
      }
    }

    const relatedIds = await this.getRelatedProfileIds(park.id, driver.driver_profile.id);
    const { lastOrders, completeCount } = await this.loadCompleteOrdersForStages(
      park.id,
      relatedIds,
    );

    let stage: string = localState ? localState.bitrixStageId : category.NotProcessed;
    const createdDate = new Date(driver.driver_profile.created_date);
    const hireDate = driverProfile.profile.hire_date
      ? new Date(driverProfile.profile.hire_date)
      : null;
    const nextStage = this.yandexFleetOrderService.resolveNextStage(
      park,
      lastOrders,
      hireDate ?? createdDate,
      completeCount,
    );

    const isWorking =
      !driver.driver_profile.work_status ||
      driver.driver_profile.work_status === DriverWorkStatus.Working;

    if (isWorking && stage === category.Archive) {
      stage = category.NotProcessed;
    }

    if (!isWorking) {
      stage = category.Archive;
    } else if (nextStage) {
      stage = nextStage;
    }

    const lastOrderDate = lastOrders.length > 0 ? new Date(lastOrders[0].bookedAt) : null;
    const firstOrderDate = await this.resolveFirstOrderDate(
      park.id,
      relatedIds,
      localState?.firstOrderDate,
    );

    const currentHash = calculateDriverHash(driverProfile, driverCar, stage);

    if (!localState) {
      await this.bitrixMapper.createProfile({
        park,
        profileId: driver.driver_profile.id,
        driverProfile,
        driverCar,
        stage,
        currentHash,
        lastOrderDate,
        firstOrderDate,
        createdDate,
        existingContactId,
        accounts: driver.accounts,
      });
      return;
    } else if (localState.dataHash !== currentHash) {
      await this.bitrixMapper.updateProfile({
        park,
        profileId: driver.driver_profile.id,
        driverProfile,
        driverCar,
        stage,
        currentHash,
        localState,
        lastOrderDate,
        createdDate,
        firstOrderDate,
        accounts: driver.accounts,
      });
      return;
    }

    let shouldSave = false;

    if (localState.lastOrderDate?.getTime() !== lastOrderDate?.getTime()) {
      localState.lastOrderDate = lastOrderDate;
      shouldSave = true;
    }
    if (localState.firstOrderDate?.getTime() !== firstOrderDate?.getTime()) {
      localState.firstOrderDate = firstOrderDate;
      shouldSave = true;
    }
    if (localState.fleetCreatedAt?.getTime() !== createdDate.getTime()) {
      localState.fleetCreatedAt = createdDate;
      shouldSave = true;
    }
    if (applyBalanceToProfile(localState, driver.accounts)) {
      shouldSave = true;
    }

    if (shouldSave) {
      await this.yandexFleetProfileRepository.save(localState);
    }
  }

  private async syncSupersededProfileLocally(
    park: YandexFleetParkEntity,
    driver: YandexFleetDriverProfileItem,
    localState: YandexFleetProfileEntity,
  ): Promise<void> {
    const category = getBitrixCategory(park.type);
    localState.bitrixStageId = category.Archive;

    const { lastOrders } = await this.loadCompleteOrdersForStages(park.id, [
      driver.driver_profile.id,
    ]);
    const lastOrderDate = lastOrders.length > 0 ? new Date(lastOrders[0].bookedAt) : null;
    if (localState.lastOrderDate?.getTime() !== lastOrderDate?.getTime()) {
      localState.lastOrderDate = lastOrderDate;
    }

    applyBalanceToProfile(localState, driver.accounts);
    localState.dataHash = '';
    await this.yandexFleetProfileRepository.save(localState);
  }

  async recalculateFootCouriers(park: YandexFleetParkEntity): Promise<void> {
    const existing = await this.syncStateRepository.findOne({
      where: { parkId: park.id, syncType: YandexFleetSyncType.FootCourierRecalc },
    });
    if (existing?.status === YandexFleetSyncStatus.Idle && existing.lastSyncedTo) {
      console.log(
        `[YandexFleetProfileService] Пересчёт пеших курьеров ${park.name} уже выполнен.`,
      );
      return;
    }

    console.log(`[YandexFleetProfileService] Пересчёт типа курьера: ${park.name}`);

    const pageSize = 100;
    let offset = 0;
    let updated = 0;
    let skipped = 0;
    let failed = 0;

    while (true) {
      const profiles = await this.yandexFleetProfileRepository.find({
        where: { parkId: park.id, supersededByProfileId: IsNull() },
        order: { yandexProfileId: 'ASC' },
        take: pageSize,
        skip: offset,
      });
      if (profiles.length === 0) break;
      offset += profiles.length;

      const linked = profiles.filter((profile) => this.hasValidBitrixLinks(profile));
      if (linked.length === 0) continue;

      const byId = new Map(linked.map((profile) => [profile.yandexProfileId, profile]));
      const ids = linked.map((profile) => profile.yandexProfileId);

      let drivers: YandexFleetDriverProfileItem[];
      try {
        drivers = await this.listDriversByIds(park, ids);
      } catch (error) {
        failed += ids.length;
        console.error(
          `[YandexFleetProfileService] Не удалось получить профили ${park.name} для пересчёта:`,
          error,
        );
        continue;
      }

      const found = new Set(drivers.map((driver) => driver.driver_profile.id));
      skipped += ids.filter((id) => !found.has(id)).length;

      for (const driver of drivers) {
        const profile = byId.get(driver.driver_profile.id);
        if (!profile) continue;

        try {
          const changed = await this.recalculateProfileCourier(park, profile, driver);
          if (changed) updated++;
          else skipped++;
        } catch (error) {
          failed++;
          console.error(
            `[YandexFleetProfileService] Ошибка пересчёта ${profile.yandexProfileId} в ${park.name}:`,
            error,
          );
        }
      }
    }

    console.log(
      `[YandexFleetProfileService] Пересчёт ${park.name} завершён. Обновлено: ${updated}, без изменений: ${skipped}, ошибок: ${failed}.`,
    );

    await this.syncStateRepository.save({
      ...(existing ?? {}),
      parkId: park.id,
      syncType: YandexFleetSyncType.FootCourierRecalc,
      status: failed > 0 ? YandexFleetSyncStatus.Failed : YandexFleetSyncStatus.Idle,
      lastSyncedTo: failed > 0 ? (existing?.lastSyncedTo ?? null) : new Date(),
      lastRunAt: new Date(),
      lastError: failed > 0 ? `Не обновлено профилей: ${failed}` : null,
      retryCount: failed > 0 ? (existing?.retryCount ?? 0) + 1 : 0,
    });
  }

  private async listDriversByIds(
    park: YandexFleetParkEntity,
    ids: string[],
  ): Promise<YandexFleetDriverProfileItem[]> {
    const collected: YandexFleetDriverProfileItem[] = [];
    const seen = new Set<string>();
    let offset = 0;

    while (collected.length < ids.length) {
      const response = await this.yandexService.getProfiles(
        park,
        ids.length,
        offset,
        new Date(0),
        ids,
      );
      const page = response.driver_profiles ?? [];
      const fresh = page.filter((driver) => !seen.has(driver.driver_profile.id));
      if (fresh.length === 0) break;

      for (const driver of fresh) seen.add(driver.driver_profile.id);
      collected.push(...fresh);
      offset += page.length;
    }

    return collected;
  }

  private async recalculateProfileCourier(
    park: YandexFleetParkEntity,
    profile: YandexFleetProfileEntity,
    driver: YandexFleetDriverProfileItem,
  ): Promise<boolean> {
    const listed = driver.car;
    const specsIncomplete = Boolean(
      listed && (listed.brand == null || listed.model == null || listed.year == null),
    );
    const listedFoot =
      !listed || isYandexFootPlaceholder(listed.brand, listed.model, listed.year);
    const storedFoot = profile.vehicleType === 'Пеший';

    if (profile.vehicleType && !specsIncomplete && listedFoot === storedFoot) return false;

    let car: YandexFleetVehicleData | undefined;
    if (listed?.id && (!listedFoot || specsIncomplete)) {
      car = await this.yandexService.getCar(park, listed.id);
    }

    const vehicleType = mapVehicleTypeName(car);
    if (profile.vehicleType === vehicleType) return false;

    const previousType = profile.vehicleType;
    const fields = this.bitrixMapper.buildCourierClassification(park, car);
    await this.bitrixService.updateDeal(profile.bitrixDealId, fields);

    profile.vehicleType = vehicleType;
    await this.yandexFleetProfileRepository.save(profile);

    const vacancy = fields[BITRIX_FIELDS.VACANCY];
    if (vacancy != null) {
      await this.bitrixDealRepository.update(
        { bitrixId: profile.bitrixDealId },
        { vacancyRaw: String(vacancy) },
      );
    }

    console.log(
      `[YandexFleetProfileService] ${park.name} / ${profile.yandexProfileId}: ${previousType || '—'} → ${vehicleType}, сделка ${profile.bitrixDealId}`,
    );
    return true;
  }
}

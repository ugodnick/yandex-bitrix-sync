import axios, { AxiosInstance } from 'axios';
import crypto from 'crypto';
import {
  YandexFleetCreateContractorProfile,
  YandexFleetDriverProfile,
  YandexDriverProfileResponse,
  YandexWorkRule,
  YandexFleetVehicleData,
  YandexOrdersResponse,
  YandexFleetUpdateCarRequest,
  YandexFleetSupplyHours,
} from '../yandex-fleet.type';
import yandexApiClient from './yandex-fleet-client';
import { YandexFleetParkEntity } from '../park/yandex-fleet-park.entity';
import { YandexFleetTransactionsResponse } from '../transaction/yandex-fleet-transaction.type';

export class YandexFleetService {
  private client: AxiosInstance = yandexApiClient;

  async getProfile(
    park: YandexFleetParkEntity,
    contractorProfileId: string,
  ): Promise<YandexFleetDriverProfile> {
    try {
      const response = await this.client.get('/v2/parks/contractors/driver-profile', {
        params: { contractor_profile_id: contractorProfileId },
        headers: this.getParkHeaders(park),
      });

      return response.data;
    } catch (error: unknown) {
      this.handleError(error, park);
    }
  }

  async getWorkRules(park: YandexFleetParkEntity): Promise<{ rules: YandexWorkRule[] }> {
    try {
      const response = await this.client.get('/v1/parks/driver-work-rules', {
        params: { park_id: park.id },
        headers: this.getParkHeaders(park),
      });

      return response.data;
    } catch (error: unknown) {
      this.handleError(error, park);
    }
  }

  async getProfiles(
    park: YandexFleetParkEntity,
    limit: number = 100,
    offset: number = 0,
    from: Date,
    ids: string[] = [],
  ): Promise<YandexDriverProfileResponse> {
    const parkQuery: {
      id: string;
      updated_at?: { from: string };
      driver_profile?: { id: string[] };
    } = { id: park.id };

    if (ids.length > 0) {
      parkQuery.driver_profile = { id: ids };
    } else {
      parkQuery.updated_at = { from: from.toISOString() };
    }

    const data = {
      query: { park: parkQuery },
      fields: {
        account: ['id', 'type', 'balance', 'balance_limit', 'currency', 'last_transaction_date'],
        car: ['id', 'brand', 'model', 'year'],
        driver_profile: ['id', 'phones', 'work_status', 'hire_date', 'created_date'],
        park: [],
      },
      limit,
      offset,
    };

    try {
      const response = await this.client.post<YandexDriverProfileResponse>(
        '/v1/parks/driver-profiles/list',
        data,
        { headers: this.getParkHeaders(park) },
      );

      return response.data;
    } catch (error: unknown) {
      this.handleError(error, park);
    }
  }

  async getCar(park: YandexFleetParkEntity, vehicleId: string): Promise<YandexFleetVehicleData> {
    try {
      const response = await this.client.get('/v2/parks/vehicles/car', {
        params: { vehicle_id: vehicleId },
        headers: this.getParkHeaders(park),
      });

      return response.data;
    } catch (error: unknown) {
      this.handleError(error, park);
    }
  }

  async updateCar(
    park: YandexFleetParkEntity,
    vehicleId: string,
    data: YandexFleetUpdateCarRequest,
  ): Promise<void> {
    try {
      await this.client.put('/v2/parks/vehicles/car', data, {
        params: { vehicle_id: vehicleId },
        headers: this.getParkHeaders(park),
      });
    } catch (error: unknown) {
      this.handleError(error, park);
    }
  }

  async getOrdersPage(
    park: YandexFleetParkEntity,
    from: Date,
    to: Date,
    cursor?: string,
  ): Promise<YandexOrdersResponse> {
    const response = await this.client.post<YandexOrdersResponse>(
      '/v1/parks/orders/list',
      {
        query: {
          park: {
            id: park.id,
            order: {
              booked_at: { from: from.toISOString(), to: to.toISOString() },
            },
          },
        },
        limit: 500,
        ...(cursor ? { cursor } : {}),
      },
      { headers: this.getParkHeaders(park) },
    );
    return response.data;
  }

  async createProfile(
    park: YandexFleetParkEntity,
    driverData: YandexFleetCreateContractorProfile,
  ): Promise<string> {
    try {
      const idempotencyToken = crypto.randomUUID();

      const response = await this.client.post('/v1/parks/contractors/profile', driverData, {
        headers: {
          'X-Idempotency-Token': idempotencyToken,
          ...this.getParkHeaders(park),
        },
      });
      return response.data.contractor_profile_id;
    } catch (error: unknown) {
      this.handleError(error, park);
    }
  }

  async getDriverSupplyHours(
    park: YandexFleetParkEntity,
    contractorProfileId: string,
    periodFrom: Date,
    periodTo: Date,
  ): Promise<YandexFleetSupplyHours> {
    try {
      const response = await this.client.get<YandexFleetSupplyHours>(
        '/v2/parks/contractors/supply-hours',
        {
          params: {
            contractor_profile_id: contractorProfileId,
            period_from: periodFrom.toISOString(),
            period_to: periodTo.toISOString(),
          },
          headers: this.getParkHeaders(park),
        },
      );

      return response.data;
    } catch (error: unknown) {
      this.handleError(error, park);
    }
  }

  async updateProfile(
    park: YandexFleetParkEntity,
    contractorProfileId: string,
    updateData: YandexFleetDriverProfile,
  ): Promise<void> {
    try {
      await this.client.put('/v2/parks/contractors/driver-profile', updateData, {
        params: {
          contractor_profile_id: contractorProfileId,
        },
        headers: this.getParkHeaders(park),
      });
    } catch (error: unknown) {
      this.handleError(error, park);
    }
  }

  async getTransactionsPage(
    park: YandexFleetParkEntity,
    from: Date,
    to: Date,
    cursor?: string,
  ): Promise<YandexFleetTransactionsResponse> {
    const response = await this.client.post<YandexFleetTransactionsResponse>(
      '/v2/parks/transactions/list',
      {
        query: {
          park: {
            id: park.id,
            transaction: {
              event_at: { from: from.toISOString(), to: to.toISOString() },
            },
          },
        },
        limit: 1000,
        ...(cursor ? { cursor } : {}),
      },
      { headers: this.getParkHeaders(park) },
    );
    return response.data;
  }

  private getParkHeaders(park: YandexFleetParkEntity) {
    return {
      'X-Client-ID': `taxi/park/${park.id}`,
      'X-Park-ID': park.id,
      'X-API-Key': park.apiKey,
    };
  }

  private handleError(error: unknown, park: YandexFleetParkEntity): never {
    const parkLabel = `${park.name} (${park.id})`;

    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const details = error.response?.data;
      const method = error.config?.method?.toUpperCase();
      const url = error.config?.url;

      console.error(
        `Yandex Fleet API Error [${status}] парк «${parkLabel}» ${method} ${url}:`,
        JSON.stringify(details, null, 2),
      );

      throw new Error(
        `Yandex Fleet API Error (status: ${status}, park: ${park.name}): ${error.message}`,
      );
    } else if (error instanceof Error) {
      console.error(`Yandex Fleet Service Internal Error, парк «${parkLabel}»:`, error.message);
      throw error;
    } else {
      console.error(`Yandex Fleet Service Unknown Error, парк «${parkLabel}»:`, error);
      throw new Error(String(error));
    }
  }
}

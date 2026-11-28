import { requestWithSession } from './auth';
import {
  clearQrCache,
  dropQrCache,
  qrCacheGeneration,
  readQrCache,
  writeQrCache,
} from './qr-cache';

export type BuildingQrResolution = {
  buildingId: string;
  buildingName: string;
  visibility: string;
  hasAccess: boolean;
  serviceStatus: 'Active' | 'Expired' | 'NotPurchased';
  serviceEndsAt: string | null;
  canStartNewSessions: boolean;
};

export type Training = {
  id: string;
  releaseId: string;
  name: string;
  description: string | null;
  status: string;
  startDate: string | null;
  endDate: string | null;
  allowedModes: string[];
  createdAt: string;
  releaseStatus: string | null;
  scenarioVersionId: string | null;
  reviewStatus: string;
};

export function resolveBuildingQr(token: string): Promise<BuildingQrResolution> {
  return requestWithSession(`/api/qr/${encodeURIComponent(token)}`);
}

export function getQrTrainings(token: string): Promise<Training[]> {
  return requestWithSession(`/api/qr/${encodeURIComponent(token)}/trainings`);
}

/** A building and the trainings its QR opens; `trainings` is empty while the building still needs a participation code. */
export type QrBuilding = { building: BuildingQrResolution; trainings: Training[] };

/** The list could not be read although the QR resolved with access: screens keep the building and show `cause`. */
export class QrTrainingsError extends Error {
  readonly building: BuildingQrResolution;

  constructor(building: BuildingQrResolution, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'QR trainings failed', { cause });
    this.name = 'QrTrainingsError';
    this.building = building;
  }
}

/**
 * Resolves the QR and lists its trainings at the same time (one round trip of waiting instead of two) and remembers
 * the answer for a moment. Outcomes are those of the two calls made one after the other: a failed resolve throws its
 * own error and the list is ignored; without access the list (refused by BE) is ignored and comes back empty; with
 * access a failed list throws QrTrainingsError carrying the building.
 */
export async function loadQrBuilding(
  accountId: string | null | undefined,
  token: string,
): Promise<QrBuilding> {
  const generation = qrCacheGeneration();
  const [resolved, listed] = await Promise.allSettled([
    resolveBuildingQr(token),
    getQrTrainings(token),
  ]);
  if (resolved.status === 'rejected') {
    if (accountId) dropQrCache(accountId, token);
    throw resolved.reason;
  }
  const building = resolved.value;
  if (building.hasAccess && listed.status === 'rejected') {
    if (accountId) dropQrCache(accountId, token);
    throw new QrTrainingsError(building, listed.reason);
  }
  const value: QrBuilding = {
    building,
    trainings: building.hasAccess && listed.status === 'fulfilled' ? listed.value : [],
  };
  if (accountId && generation === qrCacheGeneration()) writeQrCache(accountId, token, value);
  return value;
}

/** The answer of a moment ago (same account, same token), to draw from while `loadQrBuilding` checks again. */
export function cachedQrBuilding(accountId: string, token: string): QrBuilding | null {
  return readQrCache<QrBuilding>(accountId, token);
}

export async function verifyParticipationCode(buildingId: string, code: string): Promise<void> {
  try {
    await requestWithSession<void>(
      `/api/buildings/${encodeURIComponent(buildingId)}/participation/verify`,
      {
        json: { code },
      },
    );
  } finally {
    // Right or wrong, the code changes what the QR resolves to (access granted, attempts counted): nothing cached
    // stays, and a load still in flight from before does not get stored.
    clearQrCache();
  }
}

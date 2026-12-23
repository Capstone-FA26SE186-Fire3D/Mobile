import { captureSession, requestWithSession } from './auth';
import { ApiError } from './types/common';
import { playtestKeys } from '@/features/playtest/playtest-keys';
import {
  acquirePlaytestGrant,
  assertCurrentLaunch,
  assertPlaytestPackage,
  assertSamePackage,
  playtestEvidence,
  problemCode,
  singleFlight,
  type PlaytestEvidence,
  type PlaytestLaunch,
  type PlaytestStatus,
} from '@/features/playtest/playtest-flow';
import {
  applyEventReceipt,
  completionFor,
  completionSummaryFor,
  getLaunch,
  ingestUnityCallbacks,
  markCompletion,
  markLaunched,
  markRecovery,
  pendingEvents,
  pendingLaunchedSignals,
  requeueMissingRanges,
  saveLaunch,
} from '@/features/training/event-queue.native';
import { launchBelongsTo } from '@/features/training/launch-owner';
import {
  assertPackageReady,
  cachedPackagePath,
  prepareVerifiedPackage,
  readPackageScenario,
  type PackageDownloadOptions,
} from '@/features/training/package-cache.native';
import { type PackagePin } from '@/features/training/package-contract';
import {
  APP_RUNTIME_VERSION,
  BRIDGE_PROTOCOL_VERSION,
  checkUnityHandshake,
} from '@/features/training/runtime-version';
import {
  planPackageDownload,
  type PackagePlan,
  type RuntimePackageDownload,
  type TrainingMode,
} from '@/features/training/session-contract';
import { UNITY_UNAVAILABLE_MESSAGE, unityBridge } from '@/features/training/unity-bridge.native';

export type {
  PlaytestEvidence,
  PlaytestLaunch,
  PlaytestStatus,
} from '@/features/playtest/playtest-flow';

const path = (id: string, suffix = '') =>
  `/api/playtests/${encodeURIComponent(id)}${suffix ? `/${suffix}` : ''}`;

export function redeemPlaytestHandoff(code: string): Promise<PlaytestStatus> {
  return requestWithSession('/api/playtests/handoffs/redeem', { json: { code } });
}

export async function getPlaytest(id: string): Promise<PlaytestStatus> {
  const status = await requestWithSession<PlaytestStatus>(path(id));
  if (status?.id !== id) throw new Error('Máy chủ trả về lượt chạy thử khác.');
  return status;
}

function postStart(id: string, key: string): Promise<PlaytestLaunch> {
  return requestWithSession(path(id, 'start'), {
    headers: { 'Idempotency-Key': key },
    json: { runtimeVersion: APP_RUNTIME_VERSION },
  });
}

function postReissue(id: string, key: string): Promise<PlaytestLaunch> {
  return requestWithSession(path(id, 'launch-grants'), {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
  });
}

/** Cancel with a persisted key: a retry after a lost response replays instead of racing a completion. */
export function cancelPlaytest(accountId: string, id: string): Promise<PlaytestStatus> {
  const check = captureSession(accountId);
  return singleFlight(`${accountId}:${id}`, async () => {
    const key = await playtestKeys.get(accountId, id, 'cancel');
    check();
    return requestWithSession<PlaytestStatus>(path(id, 'cancel'), {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
    });
  });
}

export function heartbeatPlaytest(id: string): Promise<unknown> {
  return requestWithSession(path(id, 'heartbeat'), { method: 'POST' });
}

export function getPlaytestPackage(id: string): Promise<RuntimePackageDownload> {
  return requestWithSession(path(id, 'package'));
}

/** The playtest pin from its status; the manifest hash pins the file, revision is checked against the manifest. */
export function playtestPin(status: PlaytestStatus): PackagePin {
  assertPlaytestPackage(status);
  // releaseId here is the existing cache namespace, not a published release or permission.
  return {
    releaseId: status.scenarioVersionId,
    manifestHash: status.package.manifestHash,
    buildingId: status.buildingId,
    revisionId: status.revisionId,
    runtimeVersion: APP_RUNTIME_VERSION,
    materialLibraryVersion: null,
  };
}

async function planPlaytestPackage(status: PlaytestStatus): Promise<PackagePlan> {
  return planPackageDownload(playtestPin(status), await getPlaytestPackage(status.id));
}

/** `evidence`: the pin (build kind, artifact, QA run, hashes) of the status the files were verified against. */
export type PreparedPlaytest = {
  manifestPath: string;
  scenario: unknown;
  evidence: PlaytestEvidence;
};

/** The pinned package when it is already verified on this device (re-hashed, never downloads). */
export async function cachedPlaytestPackage(
  status: PlaytestStatus,
): Promise<PreparedPlaytest | null> {
  if (!unityBridge.available || !status.launchSession) return null;
  const pin = playtestPin(status);
  const manifestPath = await cachedPackagePath(pin);
  return manifestPath
    ? { manifestPath, scenario: await readPackageScenario(pin), evidence: playtestEvidence(status) }
    : null;
}

/**
 * Prepare step: GET /package (ten-minute signed URLs, re-fetched when they expire), download, verify the manifest and
 * every SHA-256. Cancel keeps the verified files so the next prepare resumes. Never calls /start, so it never uses Trial.
 */
export async function preparePlaytestPackage(
  status: PlaytestStatus,
  options: Omit<PackageDownloadOptions, 'refresh'> = {},
): Promise<PreparedPlaytest> {
  if (!unityBridge.available) throw new Error(UNITY_UNAVAILABLE_MESSAGE);
  if (!status.launchSession)
    throw new Error('Phiên đăng nhập này không có quyền mở lượt chạy thử.');
  const check = captureSession();
  const evidence = playtestEvidence(status);
  const initial = await planPlaytestPackage(status);
  check();
  const refresh = async () => {
    check();
    const plan = await planPlaytestPackage(status);
    check();
    // A fresh signature may change a URL, never the files already cross-checked
    // with the manifest. Check the entire list, including still-pending files.
    if (
      plan.manifest.sizeBytes !== initial.manifest.sizeBytes ||
      plan.fileCount !== initial.fileCount ||
      Object.entries(initial.files).some(
        ([path, file]) =>
          plan.files[path]?.sha256 !== file.sha256 ||
          plan.files[path]?.sizeBytes !== file.sizeBytes,
      )
    )
      throw new Error('Danh sách tệp gói chạy thử đã thay đổi khi làm mới đường dẫn.');
    return plan;
  };
  const manifestPath = await prepareVerifiedPackage(initial, { ...options, refresh });
  const scenario = await readPackageScenario(playtestPin(status));
  check();
  return { manifestPath, scenario, evidence };
}

class UnityRuntimeMismatch extends Error {
  readonly code = 'RUNTIME_MISMATCH';
}

/**
 * "Bắt đầu playtest" (Created → /start, the only call that can use Trial) and "Thử mở lại" (Launching → /launch-grants):
 * checks the embedded Unity runtime first, obtains the grant with persisted keys, records the launch for this account,
 * then opens Unity. Never called by the prepare step or automatically.
 */
export async function launchPlaytest(
  status: PlaytestStatus,
  mode: TrainingMode,
  accountId: string,
  manifestPath: string,
  verified?: PlaytestEvidence,
): Promise<PlaytestLaunch> {
  if (!unityBridge.available) throw new Error(UNITY_UNAVAILABLE_MESSAGE);
  if (!status.launchSession)
    throw new Error('Phiên đăng nhập này không có quyền mở lượt chạy thử.');
  // Before the handshake, the grant and any Trial unit: the pin must still be the package verified on this device.
  if (verified) assertSamePackage(verified, status);
  const check = captureSession(accountId);
  const mismatch = checkUnityHandshake(await unityBridge.handshake());
  if (mismatch) throw new UnityRuntimeMismatch(mismatch);
  // Before the grant: a package that is no longer complete must not use the Trial or open Unity.
  await assertPackageReady(playtestPin(status), manifestPath);
  check();
  if (status.status === 'Launching') {
    // Reconcile a delayed Launched ACK before requesting a new generation. If
    // the network is down leave both grant and queue untouched for a later retry.
    await ingestUnityCallbacks();
    check();
    await reconcilePlaytestLaunched(accountId, status.id);
    const previous = await getLaunch(status.id);
    if (
      previous &&
      (previous.state === 'launched' ||
        previous.kind !== 'Playtest' ||
        !launchBelongsTo(previous, accountId, false))
    )
      throw new Error('Lượt này đã mở hoặc thuộc phiên khác. Hãy tải lại trạng thái.');
    if (previous && (await unityBridge.activeSession()) === status.id)
      throw new Error('Lượt chạy thử đang mở trên thiết bị này.');
  }
  const grant = await acquirePlaytestGrant(
    {
      getStatus: (id) => {
        check();
        return getPlaytest(id);
      },
      start: (id, key) => {
        check();
        return postStart(id, key);
      },
      reissue: (id, key) => {
        check();
        return postReissue(id, key);
      },
    },
    playtestKeys,
    accountId,
    status,
  );
  check();
  const latest = await getPlaytest(status.id);
  check();
  assertCurrentLaunch(status, latest, grant, accountId);
  await saveLaunch(
    status.id,
    'Playtest',
    grant.generation,
    grant.expiresAt,
    manifestPath,
    accountId,
  );
  // A successfully recorded generation must not be replayed as a fresh launch.
  // Lost network replies before saveLaunch keep the original operation key.
  await playtestKeys.rotate(accountId, status.id, 'reissue');
  check();
  assertCurrentLaunch(status, latest, grant, accountId);
  try {
    await unityBridge.launch({
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      sessionId: status.id,
      kind: 'Playtest',
      mode,
      runtimeVersion: APP_RUNTIME_VERSION,
      manifestPath,
      resumeFromSequence: 0,
      locale: 'vi',
    });
  } catch (issue) {
    if ((issue as { code?: string } | null)?.code === 'ERR_UNITY_RUNTIME_MISMATCH') {
      await markRecovery(status.id, 'RUNTIME_MISMATCH');
      throw new UnityRuntimeMismatch(issue instanceof Error ? issue.message : String(issue));
    }
    throw issue;
  }
  return grant;
}

/** Codes after which a Launched signal can never be confirmed: the play is stopped and the playtest goes to recovery. */
const LAUNCH_FINAL = ['PLAYTEST_GRANT_STALE', 'PLAYTEST_GRANT_EXPIRED', 'PLAYTEST_TERMINAL'];

/**
 * Confirms Unity's `Launched` for playtests of `accountId` (the runtime loop ingests callbacks first). Valid when Unity
 * reported it in time and BE accepts the ACK by its own clock. A stale or expired grant stops
 * that play and moves the playtest to recovery ("Thử mở lại"); one failing signal never blocks the others.
 */
export async function reconcilePlaytestLaunched(accountId: string, onlyId?: string): Promise<void> {
  const check = captureSession(accountId);
  let failure: unknown = null;
  for (const signal of await pendingLaunchedSignals()) {
    if (onlyId && signal.session_id !== onlyId) continue;
    const launch = await getLaunch(signal.session_id);
    check();
    if (launch?.kind !== 'Playtest' || !launchBelongsTo(launch, accountId, false)) continue;
    const stop = async (code: string) => {
      await markLaunched(signal.native_id, signal.session_id, code);
      if ((await unityBridge.activeSession()) === signal.session_id)
        await unityBridge.abort('LaunchGrantExpired');
    };
    if (Date.parse(launch.expires_at) < (signal.received_at ?? Date.now())) {
      await stop('PLAYTEST_GRANT_EXPIRED');
      continue;
    }
    try {
      await requestWithSession(path(signal.session_id, 'launched'), {
        json: { generation: launch.generation },
      });
      check();
      await markLaunched(signal.native_id, signal.session_id);
    } catch (issue) {
      check();
      const code = problemCode(issue);
      if (code && LAUNCH_FINAL.includes(code)) await stop(code);
      else if (
        issue instanceof ApiError &&
        issue.status >= 400 &&
        issue.status < 500 &&
        issue.status !== 401
      )
        await stop(code ?? `HTTP_${issue.status}`);
      else failure ??= issue;
    }
  }
  if (failure) throw failure;
}

export type PlaytestSyncResult =
  | { kind: 'nothing' }
  | { kind: 'completed'; status: PlaytestStatus }
  | { kind: 'recovery'; code: string };

type EventsReceipt = {
  accepted: string[];
  duplicates: string[];
  conflicts: { eventId: string; code: string }[];
  acknowledgedSequence: number;
  missingRanges: { from: number; to: number }[];
};

/**
 * Sends queued events (stable IDs, ≤ 500 per batch), then the completion with the key stored when Unity's Completed was
 * persisted (a lost response replays the same key). A terminal or foreign playtest goes to recovery instead of retrying.
 */
export async function syncPlaytest(id: string, accountId?: string): Promise<PlaytestSyncResult> {
  const check = captureSession(accountId);
  if (accountId && !launchBelongsTo(await getLaunch(id), accountId, false))
    throw new Error('Hàng đợi chạy thử thuộc tài khoản khác.');
  const recover = async (code: string): Promise<PlaytestSyncResult> => {
    await markRecovery(id, code);
    return { kind: 'recovery', code };
  };
  const finalOrRecover = async (issue: unknown): Promise<PlaytestSyncResult> => {
    check();
    const code = problemCode(issue);
    if (code === 'PLAYTEST_TERMINAL') {
      const status = await getPlaytest(id);
      check();
      if (status.status === 'Completed') {
        await markCompletion(id, 'completed');
        return { kind: 'completed', status };
      }
      return recover(`PLAYTEST_${status.status.toUpperCase()}`);
    }
    if (code === 'PLAYTEST_SESSION_MISMATCH') return recover(code);
    if (issue instanceof ApiError && (issue.status === 403 || issue.status === 404))
      return recover(`HTTP_${issue.status}`);
    throw issue;
  };
  let stalled = 0;
  for (let cycle = 0; cycle < 100; cycle++) {
    const events = await pendingEvents(id);
    if (events.length === 0) break;
    check();
    let receipt: EventsReceipt;
    try {
      receipt = await requestWithSession<EventsReceipt>(path(id, 'events:batch'), {
        json: {
          events: events.map(({ eventId, sequence, schemaVersion, type, occurredAt, payload }) => ({
            eventId,
            sequence,
            schemaVersion,
            type,
            occurredAt,
            payload,
          })),
        },
      });
    } catch (issue) {
      return finalOrRecover(issue);
    }
    check();
    await applyEventReceipt(id, receipt);
    const requeued = await requeueMissingRanges(id, receipt.missingRanges);
    const progress =
      receipt.accepted.length + receipt.duplicates.length + receipt.conflicts.length + requeued;
    if (progress === 0) {
      if (++stalled > 1) return recover('EVENTS_STALLED');
    } else stalled = 0;
  }
  if ((await pendingEvents(id)).length > 0) throw new Error('Lượt chạy thử còn sự kiện chưa gửi.');
  const completion = await completionFor(id);
  if (!completion || completion.state === 'completed') return { kind: 'nothing' };
  try {
    const summary = (await completionSummaryFor(id)) ?? undefined;
    check();
    const completed = await requestWithSession<PlaytestStatus>(path(id, 'complete'), {
      headers: { 'Idempotency-Key': completion.key },
      json: {
        lastEventSequence: completion.last_sequence,
        summary,
      },
    });
    check();
    await markCompletion(id, 'completed');
    return { kind: 'completed', status: completed };
  } catch (issue) {
    check();
    if (problemCode(issue) === 'PLAYTEST_EVENTS_INCOMPLETE') {
      // BE misses events below lastEventSequence: resend what this device has; none left means they never arrived.
      const status = await getPlaytest(id);
      check();
      const requeued = await requeueMissingRanges(
        id,
        completion.last_sequence > status.acknowledgedSequence
          ? [{ from: status.acknowledgedSequence + 1, to: completion.last_sequence }]
          : [],
      );
      if (requeued === 0) return recover('PLAYTEST_EVENTS_INCOMPLETE');
      throw issue;
    }
    return finalOrRecover(issue);
  }
}

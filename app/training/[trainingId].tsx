import { useCallback, useEffect, useRef, useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { ActivityIndicator, Platform, StyleSheet, View } from 'react-native';
import {
  ArrowUpRight,
  Check,
  Info,
  KeyRound,
  Play,
  RefreshCw,
  ScanLine,
  Sparkle,
  User,
} from 'lucide-react-native';
import { ApiError } from '@/api';
import {
  cachedQrBuilding,
  loadQrBuilding,
  QrTrainingsError,
  type BuildingQrResolution,
  type QrBuilding,
  type Training,
} from '@/api/qr';
import {
  assertTrainingPackageReady,
  downloadTrainingPackage,
  getTrainingSession,
  launchStartedSession,
  prepareTrainingSession,
  scenarioModes,
  startTrainingSession,
  type TrainingSession,
} from '@/api/training';
import { Button } from '@/components/ui/Button';
import { Callout, Card, HexBadge, ProgressRing, Ribbon, StepRow } from '@/components/ui/Game';
import { Notice, PageHeader, Screen } from '@/components/ui/Screen';
import { StateScreen } from '@/components/ui/StateScreen';
import { Text } from '@/components/ui/Text';
import {
  bindPreparedSession,
  clearAttempt,
  getOrCreateAttempt,
  readAttempt,
  rotateStartKey,
  type TrainingAttempt,
} from '@/features/training/attempt-store';
import {
  cachedPackagePath,
  PackageDownloadCancelled,
  PackageNotReady,
  type PackageProgress,
} from '@/features/training/package-cache.native';
import {
  allowedTrainingModes,
  describeTrainingProblem,
  formatBytes,
  pinFromSession,
  type TrainingMode,
} from '@/features/training/session-contract';
import { isOfflineError, subscribeTrainingRuntime } from '@/features/training/training-runtime';
import { UNITY_UNAVAILABLE_MESSAGE, unityBridge } from '@/features/training/unity-bridge.native';
import { useSession } from '@/store/SessionProvider';
import { createProgressGate } from '@/features/training/progress-throttle';
import { QR_PROBLEM_TEXT, qrProblemOf, type QrProblem } from '@/features/qr/qr-problems';
import { isNewerRelease, readDownload, upsertDownload } from '@/features/training/downloads-store';
import { ModeCard, PrepareSteps, SummaryRows } from '@/features/training/components/PrepareParts';
import { modeName } from '@/features/training/mode-ui';
import { colors, fonts } from '@/theme/tokens';

type Phase =
  | { name: 'pick' }
  | { name: 'prepared'; session: TrainingSession }
  | { name: 'downloading'; session: TrainingSession; progress: PackageProgress | null }
  | { name: 'ready'; session: TrainingSession; manifestPath: string }
  | { name: 'playing'; session: TrainingSession; manifestPath: string };

const ACTIVE = ['Launching', 'Running'];
const ENDED = ['AwaitingSync', 'Completed'];

function describe(issue: unknown, fallback: string): string {
  if (issue instanceof PackageDownloadCancelled) return issue.message;
  if (issue instanceof ApiError)
    return describeTrainingProblem(issue.payload?.code, issue.status, issue.message);
  if (isOfflineError(issue))
    return 'Không có kết nối mạng. Cần mạng để chuẩn bị, tải gói và bắt đầu phiên mới.';
  return issue instanceof Error ? issue.message : fallback;
}

export default function TrainingScreen() {
  const params = useLocalSearchParams<{ trainingId: string; qr?: string; mode?: string }>();
  const trainingId = typeof params.trainingId === 'string' ? params.trainingId : '';
  const qr = typeof params.qr === 'string' ? params.qr : '';
  const { account } = useSession();
  const requestedMode = typeof params.mode === 'string' ? params.mode : '';
  // Reset all loaded data synchronously when the owner or route changes. An old
  // training must not remain actionable while the new QR permission is loading.
  return (
    <TrainingPreparation
      key={JSON.stringify([account?.id, trainingId, qr, requestedMode])}
      account={account}
      trainingId={trainingId}
      qr={qr}
      requestedMode={requestedMode}
    />
  );
}

function TrainingPreparation({
  account,
  trainingId,
  qr,
  requestedMode,
}: {
  account: ReturnType<typeof useSession>['account'];
  trainingId: string;
  qr: string;
  requestedMode: string;
}) {
  const [training, setTraining] = useState<Training | null>(null);
  const [building, setBuilding] = useState<BuildingQrResolution | null>(null);
  const [mode, setMode] = useState<TrainingMode | null>(null);
  const [phase, setPhase] = useState<Phase>({ name: 'pick' });
  /** Modes the downloaded scenario allows (null: no policy, or not downloaded yet); others are greyed out. */
  const [scenarioOnly, setScenarioOnly] = useState<TrainingMode[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [offline, setOffline] = useState(false);
  const [seatsFull, setSeatsFull] = useState(false);
  const [problem, setProblem] = useState<QrProblem>(null);
  const [newVersion, setNewVersion] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [launched, setLaunched] = useState(false);
  const [packageBytes, setPackageBytes] = useState<number | null>(null);
  const attempt = useRef<TrainingAttempt | null>(null);
  const abort = useRef<AbortController | null>(null);
  // A response belongs to the account, QR, training and mode that requested it.
  // Update during render so a late response cannot beat the effect cleanup.
  const contextKey = JSON.stringify([account?.id, trainingId, qr, mode]);
  const requestScope = useRef({ key: contextKey, generation: 0 });
  if (requestScope.current.key !== contextKey) {
    requestScope.current = { key: contextKey, generation: requestScope.current.generation + 1 };
  }
  const captureScope = () => {
    const generation = requestScope.current.generation;
    return () => requestScope.current.generation === generation;
  };
  const loadContextKey = JSON.stringify([account?.id, trainingId, qr, requestedMode]);
  const loadScope = useRef({ key: loadContextKey, generation: 0 });
  if (loadScope.current.key !== loadContextKey) {
    loadScope.current = { key: loadContextKey, generation: loadScope.current.generation + 1 };
  }
  const modes = allowedTrainingModes(training?.allowedModes);

  const load = useCallback(async () => {
    const generation = ++loadScope.current.generation;
    const isCurrent = () => loadScope.current.generation === generation;
    if (!qr) {
      setError('Hãy mở bài tập bằng cách quét QR của tòa nhà.');
      setLoading(false);
      return;
    }
    const accountId = account?.id;
    let saidRemoved = false;
    const show = async ({ building: resolved, trainings: list }: QrBuilding) => {
      setBuilding(resolved);
      if (!resolved.hasAccess) {
        setProblem('needs-code');
        return;
      }
      const found = list.find((item) => item.id === trainingId) ?? null;
      setTraining(found);
      setRemoved(!found);
      if (!found) {
        saidRemoved = true;
        setError('Bài tập không còn trong danh sách được phép của tòa nhà.');
      } else if (saidRemoved) setError('');
      const saved =
        found && accountId ? await readDownload(accountId, found.id).catch(() => null) : null;
      if (!isCurrent()) return;
      setNewVersion(!!(found && saved && isNewerRelease(saved, found)));
      const allowed = allowedTrainingModes(found?.allowedModes);
      setMode((current) =>
        current && allowed.includes(current)
          ? current
          : allowed.includes(requestedMode as TrainingMode)
            ? (requestedMode as TrainingMode)
            : allowed.length === 1
              ? allowed[0]
              : null,
      );
    };
    setLoading(true);
    setError('');
    setProblem(null);
    try {
      // Coming from the QR screen the answer is seconds old: draw from it now, the check below still runs.
      const cached = accountId ? cachedQrBuilding(accountId, qr) : null;
      if (cached?.building.hasAccess) {
        await show(cached);
        if (!isCurrent()) return;
        setLoading(false);
      }
      // Always online: a downloaded package never grants access, the QR and the allowed list are checked again.
      const fresh = await loadQrBuilding(accountId, qr);
      if (!isCurrent()) return;
      await show(fresh);
    } catch (raw) {
      if (!isCurrent()) return;
      const issue = raw instanceof QrTrainingsError ? raw.cause : raw;
      if (raw instanceof QrTrainingsError) setBuilding(raw.building);
      const kind = qrProblemOf(issue);
      if (kind) setProblem(kind);
      else setError(describe(issue, 'Không tải được bài tập.'));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [qr, trainingId, requestedMode, account?.id]);

  useEffect(() => {
    void load();
  }, [load]);

  // Leaving the screen stops the download; verified files stay on the device and the next visit resumes from them.
  useEffect(
    () => () => {
      requestScope.current.generation += 1;
      loadScope.current.generation += 1;
      abort.current?.abort();
    },
    [],
  );

  useEffect(() => {
    abort.current?.abort();
    attempt.current = null;
    setPhase({ name: 'pick' });
    setBusy(false);
    setSeatsFull(false);
    setOffline(false);
    setScenarioOnly(null);
  }, [account?.id, trainingId, qr]);

  /** Restores an unfinished attempt of this mode (crash, back navigation) without creating anything. */
  useEffect(() => {
    if (!account || !mode || !trainingId) return;
    let active = true;
    setPhase({ name: 'pick' });
    setNotice('');
    attempt.current = null;
    void (async () => {
      const stored = await readAttempt(account.id, trainingId, mode);
      if (!active || !stored?.sessionId) return;
      attempt.current = stored;
      try {
        const session = await getTrainingSession(stored.sessionId);
        if (!active) return;
        if (session.status === 'Prepared') await showPrepared(session, () => active);
        else if (ENDED.includes(session.status) || ACTIVE.includes(session.status)) {
          setNotice('Bạn có một phiên trước của chế độ này chưa xem kết quả.');
          setPhase({ name: 'pick' });
        } else await clearAttempt(account.id, trainingId, mode);
      } catch {
        // Offline or the preparation vanished: the Trainee can prepare again explicitly.
      }
    })();
    return () => {
      active = false;
    };
  }, [account?.id, trainingId, mode, qr]);

  /** "Bài đã tải": remembered only after the package is verified on this device; never URLs, codes or grants. */
  async function rememberDownload(session: TrainingSession) {
    if (!account || !training || !building) return;
    const pin = pinFromSession(session);
    await upsertDownload(account.id, {
      trainingId: training.id,
      trainingName: training.name,
      buildingId: building.buildingId,
      buildingName: building.buildingName,
      qrToken: qr,
      releaseId: pin.releaseId,
      manifestHash: pin.manifestHash,
      runtimeVersion: pin.runtimeVersion,
      savedAt: new Date().toISOString(),
    }).catch(() => undefined);
  }

  /** `isCurrent` lets a restore drop its result when the mode changed during the (seconds long) package check. */
  async function showPrepared(session: TrainingSession, isCurrent: () => boolean = () => true) {
    if (!isCurrent()) return;
    pinFromSession(session);
    if (unityBridge.available) {
      const cached = await cachedPackagePath(pinFromSession(session)).catch(() => null);
      if (!isCurrent()) return;
      if (cached) {
        void rememberDownload(session);
        setPhase({ name: 'ready', session, manifestPath: cached });
        return;
      }
    }
    setPhase({ name: 'prepared', session });
  }

  async function prepare() {
    if (loading || busy || !account || !mode || !training || training.id !== trainingId) return;
    const isCurrent = captureScope();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      let current = await getOrCreateAttempt(account.id, training.id, mode);
      if (!isCurrent()) return;
      const first = await prepareTrainingSession(training.id, mode, current.prepareKey);
      if (!isCurrent()) return;
      let session = await getTrainingSession(first.id);
      if (!isCurrent()) return;
      if (session.status !== 'Prepared') {
        // The key replayed an expired or already played preparation: this is a new attempt with a new key.
        await clearAttempt(account.id, training.id, mode);
        if (!isCurrent()) return;
        current = await getOrCreateAttempt(account.id, training.id, mode);
        if (!isCurrent()) return;
        const next = await prepareTrainingSession(training.id, mode, current.prepareKey);
        if (!isCurrent()) return;
        session = await getTrainingSession(next.id);
        if (!isCurrent()) return;
        if (session.status !== 'Prepared')
          throw new Error('BE không trả phiên chuẩn bị mới. Hãy thử lại.');
      }
      const bound = await bindPreparedSession(account.id, current, session.id);
      if (!isCurrent()) return;
      attempt.current = bound;
      await showPrepared(session, isCurrent);
    } catch (issue) {
      if (!isCurrent()) return;
      setError(describe(issue, 'Không chuẩn bị được phiên.'));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  async function download(session: TrainingSession) {
    if (abort.current) return;
    const isCurrent = captureScope();
    const controller = new AbortController();
    const worthDrawing = createProgressGate();
    abort.current = controller;
    setError('');
    setPhase({ name: 'downloading', session, progress: null });
    try {
      const manifestPath = await downloadTrainingPackage(session, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (!worthDrawing(progress)) return;
          if (!isCurrent()) return;
          if (progress.totalBytes > 0) setPackageBytes(progress.totalBytes);
          setPhase({ name: 'downloading', session, progress });
        },
      });
      if (!isCurrent()) return;
      void rememberDownload(session);
      setPhase({ name: 'ready', session, manifestPath });
    } catch (issue) {
      if (!isCurrent()) return;
      setPhase({ name: 'prepared', session });
      setError(describe(issue, 'Không tải được gói nhiệm vụ.'));
    } finally {
      if (abort.current === controller) abort.current = null;
    }
  }

  async function start(session: TrainingSession, manifestPath: string) {
    if (!account || !mode || !attempt.current?.startKey) return;
    const isCurrent = captureScope();
    let currentAttempt = attempt.current;
    setBusy(true);
    setError('');
    setNotice('');
    setOffline(false);
    setLaunched(false);
    try {
      if (unityBridge.available) await assertTrainingPackageReady(session, manifestPath);
      if (!isCurrent()) return;
      const started = await startTrainingSession(
        session,
        currentAttempt.startKey!,
        async () => {
          currentAttempt = await rotateStartKey(account.id, currentAttempt);
          if (isCurrent()) attempt.current = currentAttempt;
          return currentAttempt.startKey!;
        },
        isCurrent,
      );
      if (!isCurrent()) return;
      setPhase({ name: 'playing', session: started.session, manifestPath });
      await launchStartedSession(started, manifestPath, 0, account.id, isCurrent);
    } catch (issue) {
      if (!isCurrent()) return;
      if (issue instanceof PackageNotReady) {
        setPhase({ name: 'prepared', session });
        setError(issue.message);
        return;
      }
      setPhase({ name: 'ready', session, manifestPath });
      if (isOfflineError(issue)) setOffline(true);
      else if (issue instanceof ApiError && issue.payload?.code === 'LEARNER_LIMIT_REACHED')
        setSeatsFull(true);
      else setError(describe(issue, 'Không bắt đầu được phiên.'));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  // The training may list a mode its scenario does not allow; Unity would refuse it after loading (MODE_NOT_ALLOWED).
  // Once the package is on the device its scenario decides: such modes are greyed out and a prepared one goes back.
  const readyId = phase.name === 'ready' ? phase.session.id : null;
  useEffect(() => {
    if (phase.name !== 'ready') return;
    const session = phase.session;
    let active = true;
    void scenarioModes(session)
      .then((allowed) => {
        if (!active) return;
        setScenarioOnly(allowed);
        if (allowed && !allowed.includes(session.mode as TrainingMode)) {
          setError(`Kịch bản này không mở chế độ ${modeName(session.mode)}. Hãy chọn chế độ khác.`);
          setMode(null);
          setPhase({ name: 'pick' });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [readyId]);

  const playingId = phase.name === 'playing' ? phase.session.id : null;
  useEffect(() => {
    if (!playingId || phase.name !== 'playing') return;
    const current = phase;
    let launched = false;
    const openResult = () =>
      router.replace({
        pathname: '/training/session/[sessionId]',
        params: { sessionId: current.session.id, trainingId, qr, mode: current.session.mode },
      });
    return subscribeTrainingRuntime((event) => {
      if (event.kind === 'runtime-mismatch') {
        setError(event.message);
        return;
      }
      if (event.kind !== 'unity') return;
      const message = event.message;
      if (message.sessionId && message.sessionId !== current.session.id) return;
      if (message.type === 'Launched') {
        launched = true;
        setLaunched(true);
      } else if (message.type === 'Completed') openResult();
      else if (message.type === 'Error') {
        const payload = (message.payload ?? {}) as { code?: string; message?: string };
        if (payload.code === 'LAUNCH_CANCELLED') setNotice('Đã hủy mở màn chơi.');
        else if (payload.code === 'MODE_NOT_ALLOWED') {
          const refused = current.session.mode as TrainingMode;
          setScenarioOnly((known) =>
            (known ?? allowedTrainingModes(training?.allowedModes)).filter((m) => m !== refused),
          );
          setError(`Kịch bản này không mở chế độ ${modeName(refused)}. Hãy chọn chế độ khác.`);
        } else {
          console.warn('[training] game error', payload.code, payload.message);
          setError(
            'Màn chơi gặp lỗi và đã dừng. Hãy thử lại; nếu vẫn lỗi, hãy tải lại gói nhiệm vụ.',
          );
        }
        if (!launched)
          setPhase({ name: 'ready', session: current.session, manifestPath: current.manifestPath });
      } else if (message.type === 'Exited') {
        if (launched) openResult();
        else
          setPhase({ name: 'ready', session: current.session, manifestPath: current.manifestPath });
      }
    });
  }, [playingId]);

  async function backToUnity() {
    try {
      if (!(await unityBridge.show())) {
        setNotice('Màn chơi đã đóng. Dữ liệu đã ghi được giữ trên máy và sẽ được đồng bộ.');
        if (playingId)
          router.replace({
            pathname: '/training/session/[sessionId]',
            params: { sessionId: playingId, trainingId, qr, mode: mode ?? '' },
          });
      }
    } catch (issue) {
      setError(describe(issue, 'Không mở lại được màn chơi.'));
    }
  }

  const canStartNew = building?.canStartNewSessions !== false;
  const progress = phase.name === 'downloading' ? phase.progress : null;
  const percent =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.bytesDone / progress.totalBytes) * 100))
      : 0;
  const title = training?.name ?? 'Chuẩn bị tập huấn';
  const back = () => router.back();

  if (problem) {
    const text = QR_PROBLEM_TEXT[problem];
    return (
      <StateScreen
        header={title}
        onBack={back}
        icon={problem === 'needs-code' ? KeyRound : ScanLine}
        tone="warning"
        ribbon={text.ribbon}
        title={text.title}
        body={text.body}
        actions={
          <>
            {problem === 'needs-code' ? (
              <Button
                title="Nhập mã tham gia"
                icon={KeyRound}
                onPress={() => router.replace(`/qr/${encodeURIComponent(qr)}`)}
              />
            ) : (
              <Button
                title="Quét lại mã QR"
                icon={ScanLine}
                onPress={() => router.replace('/scan-qr')}
              />
            )}
            <Button
              title="Về trang chủ"
              variant="ghost"
              onPress={() => router.replace('/(tabs)')}
            />
          </>
        }
      />
    );
  }

  if (seatsFull)
    return (
      <StateScreen
        header={title}
        onBack={back}
        icon={User}
        tone="warning"
        ribbon="Hết suất học viên"
        title="Tòa nhà đã hết suất"
        body="Gói hiện tại đã đủ số tài khoản học viên được cấp suất. Quét lại hoặc đổi máy không tạo thêm suất. Hãy liên hệ tổ chức để kiểm tra quyền học của bạn."
        actions={
          <>
            <Button title="Về tòa nhà" variant="secondary" size="sm" onPress={back} />
            <Button title="Trang chủ" variant="ghost" onPress={() => router.replace('/(tabs)')} />
          </>
        }
      />
    );

  if (phase.name === 'playing' && !launched)
    return (
      <View style={styles.opening}>
        <ActivityIndicator color={colors.ember} size="large" />
        <Text style={styles.openingTitle}>Đang mở màn chơi…</Text>
        <Text muted style={{ fontSize: 13 }}>
          {[training?.name, building?.buildingName].filter(Boolean).join(' · ')}
        </Text>
        <View style={styles.hint}>
          <Info size={16} color={colors.muted} strokeWidth={2} />
          <Text variant="small" muted>
            Nhấn Back để hủy khi đang tải
          </Text>
        </View>
        {!!error && <Notice error>{error}</Notice>}
      </View>
    );

  const footer =
    phase.name === 'pick' && training ? (
      <Button
        title="Chuẩn bị phiên"
        icon={ArrowUpRight}
        loading={busy}
        disabled={loading || !mode || !canStartNew}
        onPress={() => void prepare()}
      />
    ) : phase.name === 'prepared' && unityBridge.available ? (
      <Button
        title="Tải gói nhiệm vụ"
        icon={ArrowUpRight}
        onPress={() => void download(phase.session)}
      />
    ) : phase.name === 'downloading' ? (
      <Button title="Hủy tải" variant="secondary" onPress={() => abort.current?.abort()} />
    ) : phase.name === 'ready' ? (
      <Button
        title="Bắt đầu phiên"
        icon={Play}
        loading={busy}
        disabled={!canStartNew}
        onPress={() => void start(phase.session, phase.manifestPath)}
      />
    ) : undefined;

  return (
    <Screen footer={footer} contentStyle={{ padding: 16, gap: 14 }}>
      <PageHeader
        title={title}
        subtitle={
          phase.name === 'playing'
            ? 'Phiên đang chạy'
            : phase.name === 'pick'
              ? 'Bước 1/3 · Chọn chế độ'
              : modeName(phase.session.mode)
        }
        onBack={back}
      />
      {loading && <ActivityIndicator color={colors.ember} />}
      {phase.name !== 'playing' && training && (
        <PrepareSteps step={phase.name === 'pick' ? 1 : phase.name === 'ready' ? 3 : 2} />
      )}
      {offline && phase.name === 'ready' && (
        <Callout tone="warning">
          Không có mạng. Gói đã sẵn sàng; hãy kết nối để bắt đầu phiên.
        </Callout>
      )}
      {newVersion && phase.name === 'pick' && (
        <Callout tone="info">
          Bài có phiên bản mới. Khi chuẩn bị phiên, ứng dụng sẽ tải gói mới thay cho bản đã tải.
        </Callout>
      )}
      {!!error && <Notice error>{error}</Notice>}
      {!!notice && <Notice>{notice}</Notice>}
      {removed && (
        <Button
          title="Mở danh sách bài của tòa nhà"
          variant="secondary"
          size="sm"
          onPress={() => router.replace(`/qr/${encodeURIComponent(qr)}`)}
        />
      )}
      {building && !canStartNew && (
        <Callout tone="warning">
          Tòa nhà chưa có dịch vụ đang hoạt động hoặc bạn chưa có quyền; không thể bắt đầu phiên
          mới.
        </Callout>
      )}

      {training && phase.name === 'pick' && (
        <>
          <Text variant="caps" style={{ letterSpacing: 1.5 }}>
            CHỌN CÁCH CHƠI
          </Text>
          <View style={{ gap: 14 }} accessibilityRole="radiogroup">
            {modes.length === 0 && <Text muted>Bài tập chưa mở chế độ nào.</Text>}
            {modes.map((item) => (
              <ModeCard
                key={item}
                mode={item}
                selected={item === mode}
                disabled={busy || (scenarioOnly !== null && !scenarioOnly.includes(item))}
                note={
                  scenarioOnly !== null && !scenarioOnly.includes(item)
                    ? 'Kịch bản không mở chế độ này'
                    : undefined
                }
                onPress={() => setMode(item)}
              />
            ))}
          </View>
          <Callout tone="info">
            Quét QR, chuẩn bị và tải bài chưa tính suất. Suất được cấp khi bắt đầu học lần đầu trong
            thời hạn của gói. Học lại hoặc đổi máy với cùng tài khoản và quyền dịch vụ không tính
            thêm suất.
          </Callout>
          <Button
            title="Hỏi AI cách hoàn thành bài này"
            icon={Sparkle}
            variant="secondary"
            size="sm"
            disabled={busy}
            onPress={() => router.push({ pathname: '/ai', params: { trainingId: training.id } })}
          />
          {!!notice && !!attempt.current?.sessionId && (
            <Button
              title="Xem phiên trước"
              variant="secondary"
              size="sm"
              onPress={() =>
                router.push({
                  pathname: '/training/session/[sessionId]',
                  params: {
                    sessionId: attempt.current!.sessionId!,
                    trainingId,
                    qr,
                    mode: mode ?? '',
                  },
                })
              }
            />
          )}
        </>
      )}

      {(phase.name === 'prepared' || phase.name === 'downloading') && (
        <>
          <View style={styles.center}>
            <ProgressRing value={percent / 100}>
              <Text style={styles.percent}>{percent}%</Text>
              <Text variant="small" muted>
                {phase.name === 'downloading' ? 'đang tải' : 'chưa tải'}
              </Text>
            </ProgressRing>
            <Text style={styles.stageTitle}>
              {phase.name === 'downloading' ? 'Đang tải gói nhiệm vụ' : 'Sẵn sàng tải gói nhiệm vụ'}
            </Text>
            {progress && (
              <Text muted style={{ fontSize: 13 }}>
                {formatBytes(progress.bytesDone)} / {formatBytes(progress.totalBytes)} · tệp{' '}
                {progress.fileIndex}/{progress.fileCount}
              </Text>
            )}
          </View>
          <Card contentStyle={{ gap: 12 }}>
            <StepRow
              label="Kiểm tra phần đã tải"
              state={!progress ? 'pending' : progress.phase === 'checking' ? 'active' : 'done'}
            />
            <StepRow
              label="Tải các tệp còn lại"
              state={
                !progress || progress.phase === 'checking'
                  ? 'pending'
                  : progress.phase === 'downloading'
                    ? 'active'
                    : 'done'
              }
            />
            <StepRow
              label="Kiểm tra tệp không bị lỗi"
              state={
                progress?.phase === 'verifying'
                  ? 'active'
                  : progress?.phase === 'ready'
                    ? 'done'
                    : 'pending'
              }
            />
          </Card>
          {phase.name === 'prepared' && !unityBridge.available ? (
            <Notice error>{UNITY_UNAVAILABLE_MESSAGE}</Notice>
          ) : (
            <Text variant="small" dim style={{ textAlign: 'center', lineHeight: 18 }}>
              Nên dùng Wi-Fi. Nếu bị gián đoạn, phần đã tải và đã kiểm tra được giữ lại để tải tiếp.
            </Text>
          )}
          {Platform.OS === 'android' && (
            <Text variant="small" dim style={{ textAlign: 'center', lineHeight: 18 }}>
              Nếu bạn cho camera quyền “Chỉ lần này”, Android có thể tự đóng ứng dụng khi đang tải.
              Hãy chọn “Khi dùng ứng dụng” trong Cài đặt quyền để việc tải không bị ngắt.
            </Text>
          )}
        </>
      )}

      {phase.name === 'ready' && (
        <>
          <View style={styles.center}>
            <HexBadge icon={Check} tone="exit" size={120} />
            <Ribbon label="Gói sẵn sàng" color={colors.exit} shadow="#1F6B44" />
            <Text muted style={{ fontSize: 13 }}>
              Đã tải và kiểm tra toàn vẹn
            </Text>
          </View>
          <Card contentStyle={{ gap: 10 }}>
            <SummaryRows
              rows={[
                ['Nhiệm vụ', training?.name],
                ['Chế độ', modeName(phase.session.mode)],
                ['Tòa nhà', building?.buildingName],
                ['Dung lượng', packageBytes ? formatBytes(packageBytes) : null],
              ]}
            />
          </Card>
          <Callout tone="info">
            Bắt đầu phiên cần mạng. Sau khi bắt đầu, mất mạng vẫn chơi tiếp và kết quả lưu trên máy.
          </Callout>
        </>
      )}

      {phase.name === 'playing' && (
        <Card accent contentStyle={styles.playing}>
          <HexBadge icon={Play} size={96} />
          <Ribbon label="Đang trong màn chơi" />
          <Text style={styles.playingTitle}>Phiên của bạn đang mở</Text>
          <Text muted style={{ fontSize: 13, lineHeight: 20, textAlign: 'center' }}>
            Mất mạng vẫn chơi tiếp được. Kết quả lưu trên máy và tự gửi khi có mạng.
          </Text>
          <Button
            title="Tiếp tục chơi"
            icon={Play}
            style={{ alignSelf: 'stretch' }}
            onPress={() => void backToUnity()}
          />
        </Card>
      )}
      {phase.name === 'prepared' && !!error && unityBridge.available && (
        <Button
          title="Thử tải lại"
          icon={RefreshCw}
          variant="secondary"
          size="sm"
          onPress={() => void download(phase.session)}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', gap: 12, paddingVertical: 6 },
  percent: { fontFamily: fonts.black, fontSize: 40, lineHeight: 50 },
  stageTitle: { fontFamily: fonts.black, fontSize: 19, lineHeight: 25, textAlign: 'center' },
  opening: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 20,
    padding: 24,
    backgroundColor: colors.bg,
  },
  openingTitle: { fontFamily: fonts.black, fontSize: 22, lineHeight: 29 },
  hint: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: 2,
    borderColor: colors.lineStrong,
    backgroundColor: colors.surface,
  },
  playing: { alignItems: 'center', gap: 12, padding: 20, backgroundColor: colors.surfaceRaised },
  playingTitle: { fontFamily: fonts.black, fontSize: 21, lineHeight: 28, textAlign: 'center' },
});

import { useEffect, useRef, useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import * as Crypto from 'expo-crypto';
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BookOpen, History, Lock } from 'lucide-react-native';
import { ApiError } from '@/api';
import {
  getAiQuota,
  getAiRequest,
  listAiRequests,
  submitAiQuestion,
  type AiQuota,
  type AiRequest,
} from '@/api/trainee-ai';
import { IconButton } from '@/components/ui/Button';
import { Bubble, Composer } from '@/components/ui/Chat';
import { Callout, Pill } from '@/components/ui/Game';
import { Notice, PageHeader } from '@/components/ui/Screen';
import { StateView } from '@/components/ui/StateScreen';
import { Text } from '@/components/ui/Text';
import { aiContextFromParams, aiContextLabel, aiSuggestions } from '@/features/ai/suggestions';
import { aiPollDelay } from '@/features/ai/poll-delay';
import { useSession } from '@/store/SessionProvider';
import { colors } from '@/theme/tokens';

function describe(issue: unknown): string {
  if (issue instanceof ApiError) {
    if (issue.payload?.code === 'AI_DAILY_QUOTA_EXHAUSTED') return 'Bạn đã dùng hết lượt hôm nay.';
    if (issue.payload?.code === 'AI_BLOCKED_DURING_ASSESSMENT')
      return 'Không thể hỏi AI khi đang làm bài Đánh giá.';
    if (issue.payload?.code === 'AI_CONTEXT_NOT_FOUND')
      return 'Bài học này không còn khả dụng để hỏi AI.';
    if (issue.payload?.code === 'AI_PROVIDER_UNAVAILABLE') return 'Dịch vụ AI chưa sẵn sàng.';
    return issue.message;
  }
  return issue instanceof Error
    ? issue.message
    : 'Không kết nối được máy chủ FET3D. Kiểm tra mạng rồi thử lại.';
}

const PENDING = ['Accepted', 'Processing'];
const time = (iso: string) =>
  new Date(iso).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });

function Answer({ request }: { request: AiRequest }) {
  if (request.resultWithheld)
    return (
      <Bubble>
        <Text muted>Kết quả đã bị ẩn vì ngữ cảnh không còn được phép xem.</Text>
      </Bubble>
    );
  if (PENDING.includes(request.status))
    return (
      <Bubble>
        <View style={styles.dots} accessibilityLabel="AI đang trả lời">
          {[1, 0.7, 0.45].map((opacity) => (
            <View key={opacity} style={[styles.dot, { opacity }]} />
          ))}
        </View>
      </Bubble>
    );
  if (request.status === 'Failed')
    return <Callout tone="danger">Chưa trả lời được câu này. Hãy thử hỏi lại.</Callout>;
  if (request.status === 'NeedsReconcile')
    return <Callout tone="info">Yêu cầu đang chờ đối soát. Hãy kiểm tra lại sau.</Callout>;
  return (
    <Bubble>
      <Text style={styles.text}>
        {request.result?.answer ?? request.result?.message ?? 'Không có câu trả lời.'}
      </Text>
      {!!request.citations?.length && (
        <View style={styles.citations}>
          {request.citations.map((citation, index) => (
            <Pill key={index} label={citation.title} tone="info" />
          ))}
        </View>
      )}
    </Bubble>
  );
}

export default function AiScreen() {
  const { account } = useSession();
  const params = useLocalSearchParams<{
    postId?: string;
    versionId?: string;
    sessionId?: string;
    trainingId?: string;
  }>();
  const aiContext = aiContextFromParams(params);
  const suggestions = aiSuggestions(aiContext);
  const [quota, setQuota] = useState<AiQuota | null>(null);
  const [requests, setRequests] = useState<AiRequest[]>([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const keyRef = useRef<string | null>(null);
  const scroll = useRef<ScrollView>(null);
  const followLatest = useRef(true);
  const previousOffset = useRef(0);
  const [keyboardVisible, setKeyboardVisible] = useState(() => Keyboard.isVisible());

  useEffect(() => {
    const show = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      () => setKeyboardVisible(true),
    );
    const hide = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setKeyboardVisible(false),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  function scrollToLatest() {
    if (followLatest.current) scroll.current?.scrollToEnd({ animated: false });
  }

  // A request can replace a row without changing the scroll view's content size.
  // Follow the committed rows, but leave the viewport alone while reading history.
  useEffect(() => {
    const frame = requestAnimationFrame(scrollToLatest);
    return () => cancelAnimationFrame(frame);
  }, [requests]);

  async function refresh() {
    if (!account) return;
    setError('');
    try {
      const [nextQuota, page] = await Promise.all([getAiQuota(), listAiRequests()]);
      setQuota(nextQuota);
      setRequests(page.items ?? []);
    } catch (issue) {
      setError(describe(issue));
    }
  }

  const replace = (next: AiRequest) =>
    setRequests((current) => [
      next,
      ...current.filter((item) => item.requestId !== next.requestId),
    ]);

  useEffect(() => {
    void refresh();
  }, [account?.id]);
  const pendingId = requests.find((item) => PENDING.includes(item.status))?.requestId;
  useEffect(() => {
    if (!pendingId) return;
    let active = true;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout>;
    // One check at a time: the next wait starts when the answer is back, so a slow network never stacks requests.
    // 1 s, 2 s, 3 s, then every 5 s: a quick answer shows in about a second instead of after the first 5 s tick.
    const check = () => {
      void getAiRequest(pendingId)
        .then((next) => {
          if (!active) return;
          setRequests((current) =>
            current.map((item) => (item.requestId === next.requestId ? next : item)),
          );
        })
        .catch((issue) => {
          if (active) setError(describe(issue));
        })
        .finally(() => {
          if (active) timer = setTimeout(check, aiPollDelay(attempt++));
        });
    };
    timer = setTimeout(check, aiPollDelay(attempt++));
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pendingId]);

  async function submit(preset?: string) {
    const text = (preset ?? question).trim();
    if (!text || busy || !quota?.canSubmit) return;
    if (preset) keyRef.current = null;
    setBusy(true);
    setError('');
    keyRef.current ??= Crypto.randomUUID();
    try {
      const accepted = await submitAiQuestion(text, aiContext, keyRef.current);
      followLatest.current = true;
      replace(accepted);
      if (!preset) setQuestion('');
      keyRef.current = null;
      setQuota(await getAiQuota());
    } catch (issue) {
      setError(describe(issue));
    } finally {
      setBusy(false);
    }
  }

  const blocked = !!quota?.blockedByAssessment;
  const exhausted = !!quota && !blocked && (!quota.canSubmit || quota.remainingUnits <= 0);
  const tooLong = !!(quota?.maxInputChars && question.length > quota.maxInputChars);
  const canSend = !!quota?.canSubmit && !!question.trim() && !tooLong && !busy;
  const subtitle = !quota
    ? undefined
    : exhausted
      ? 'Hết lượt hôm nay'
      : quota.dailyUnits
        ? `Còn ${quota.remainingUnits}/${quota.dailyUnits} lượt hôm nay`
        : `Còn ${quota.remainingUnits} lượt hôm nay`;
  const context = aiContextLabel(aiContext);
  const thread = [...requests].reverse();

  return (
    <KeyboardAvoidingView style={styles.safe} behavior="padding" keyboardVerticalOffset={0}>
      <SafeAreaView
        style={styles.safe}
        edges={keyboardVisible ? ['top', 'left', 'right'] : ['top', 'left', 'right', 'bottom']}
      >
        <View style={styles.header}>
          <PageHeader title="Trợ lý AI" subtitle={subtitle} onBack={() => router.back()}>
            {account && (
              <IconButton icon={History} label="Tải lại lịch sử" onPress={() => void refresh()} />
            )}
          </PageHeader>
        </View>
        <View style={styles.context}>
          <BookOpen size={14} color={colors.muted} strokeWidth={2} />
          <Text variant="small" muted style={{ flex: 1 }}>
            {blocked ? 'Đang làm bài Đánh giá' : context}
          </Text>
        </View>
        <ScrollView
          ref={scroll}
          testID="ai-thread"
          style={styles.viewport}
          contentContainerStyle={styles.thread}
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
            // Content growth between scrollToEnd and its event is not a user scroll up.
            const nearEnd = contentSize.height - layoutMeasurement.height - contentOffset.y <= 32;
            if (nearEnd) followLatest.current = true;
            else if (contentOffset.y < previousOffset.current) followLatest.current = false;
            previousOffset.current = contentOffset.y;
          }}
          onLayout={scrollToLatest}
          onContentSizeChange={scrollToLatest}
        >
          {!account ? (
            <Notice>Đăng nhập học viên để hỏi AI và xem lịch sử.</Notice>
          ) : blocked ? (
            <StateView
              icon={Lock}
              tone="warning"
              ribbon="AI tạm khóa"
              body="Bạn không thể hỏi AI khi đang làm bài Đánh giá. Hoàn thành hoặc đóng phiên để hỏi lại."
            />
          ) : (
            <>
              {thread.map((item) => (
                <View key={item.requestId} style={{ gap: 12 }}>
                  <Bubble mine>
                    <Text style={styles.text}>{item.input.text}</Text>
                  </Bubble>
                  <Answer request={item} />
                </View>
              ))}
              {exhausted && (
                <Callout tone="danger">
                  {`Bạn đã dùng hết lượt hôm nay. Lượt mới được làm mới lúc ${time(quota!.resetsAt)}.`}
                </Callout>
              )}
            </>
          )}
          {!!error && <Notice error>{error}</Notice>}
        </ScrollView>
        {account && !blocked && !exhausted && suggestions.length > 0 && (
          <View style={styles.suggestions}>
            {suggestions.map((item) => (
              <Pressable
                key={item}
                accessibilityRole="button"
                disabled={busy || !quota?.canSubmit}
                onPress={() => void submit(item)}
                style={({ pressed }) => [
                  styles.suggestion,
                  (busy || !quota?.canSubmit) && { opacity: 0.5 },
                  pressed && { borderColor: colors.ember },
                ]}
              >
                <Text variant="small">{item}</Text>
              </Pressable>
            ))}
          </View>
        )}
        {account && (
          <Composer
            label="Câu hỏi AI"
            sendLabel="Gửi câu hỏi"
            value={question}
            editable={!blocked && !exhausted}
            onChangeText={(value) => {
              setQuestion(value);
              keyRef.current = null;
            }}
            onSend={() => void submit()}
            canSend={canSend}
            busy={busy}
            placeholder={
              blocked
                ? 'Đang khóa khi làm bài Đánh giá'
                : exhausted
                  ? 'Hết lượt — chờ sang ngày mới'
                  : 'Hỏi về bài học, kết quả của bạn…'
            }
            footnote={
              tooLong
                ? `Câu hỏi tối đa ${quota?.maxInputChars} ký tự.`
                : `Mỗi câu hỏi dùng khoảng ${quota?.estimatedReserve ?? 1} lượt · AI có thể sai, hãy kiểm tra nguồn`
            }
          />
        )}
      </SafeAreaView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  viewport: { flex: 1, minHeight: 0 },
  header: { paddingHorizontal: 16, paddingVertical: 6 },
  context: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: colors.bgSoft,
  },
  thread: { padding: 16, gap: 12, flexGrow: 1 },
  text: { fontSize: 14, lineHeight: 21 },
  citations: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  dots: { flexDirection: 'row', gap: 6, paddingVertical: 4 },
  suggestions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  suggestion: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.bgSoft,
  },
  dot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.ember },
});

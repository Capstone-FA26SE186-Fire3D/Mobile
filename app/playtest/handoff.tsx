import { useEffect, useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { ArrowUpRight, RefreshCw, ScanLine, User, X } from 'lucide-react-native';
import { redeemPlaytestHandoff } from '@/api/playtest';
import { Button } from '@/components/ui/Button';
import { StateScreen } from '@/components/ui/StateScreen';
import { validHandoffCode } from '@/features/playtest/pending-handoff';
import { describePlaytestProblem, handoffView, problemCode, responseMayBeLost } from '@/features/playtest/playtest-flow';
import { saveRecentPlaytest } from '@/features/playtest/recent-playtest';
import { useSession } from '@/store/SessionProvider';

export default function PlaytestHandoffScreen() {
  const { code } = useLocalSearchParams<{ code: string }>();
  const valid = typeof code === 'string' && validHandoffCode(code);
  const { account, setPendingHandoffCode, signOut } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retryable, setRetryable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const view = handoffView(valid, account);

  useEffect(() => {
    if (view !== 'redeem' || !account) return;
    let active = true;
    setBusy(true);
    setRetryable(false);
    setError('');
    redeemPlaytestHandoff(code)
      .then(async (status) => {
        if (!active) return;
        await saveRecentPlaytest(account.id, status.id);
        if (!active) return;
        await setPendingHandoffCode(null);
        if (!active) return;
        router.replace({ pathname: '/playtest', params: { id: status.id } });
      })
      .catch((issue) => {
        if (!active) return;
        const invalid = problemCode(issue)?.startsWith('PLAYTEST_HANDOFF_');
        if (invalid) void setPendingHandoffCode(null).catch(() => undefined);
        setRetryable(responseMayBeLost(issue));
        setError(describePlaytestProblem(issue, 'Không nhận được mã chạy thử.'));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [view, code, account?.id, setPendingHandoffCode, attempt]);

  async function login() {
    if (!valid) return;
    await setPendingHandoffCode(code);
    router.push('/login');
  }

  const rescan = () => router.replace('/scan-qr');
  const leave = () => (router.canGoBack() ? router.back() : router.replace('/'));

  if (view === 'login')
    return (
      <StateScreen
        icon={User}
        tone="info"
        ribbon="Cần đăng nhập"
        title="Đăng nhập để nhận lượt chạy thử"
        body="Dùng tài khoản tổ chức đã tạo lượt chạy thử trên web."
        actions={
          <Button
            title="Đăng nhập và nhận lượt chạy thử"
            icon={ArrowUpRight}
            onPress={() => void login()}
          />
        }
      />
    );
  if (view === 'wrong-role')
    return (
      <StateScreen
        icon={User}
        tone="warning"
        ribbon="Sai loại tài khoản"
        title="Chạy thử chỉ dành cho tài khoản tổ chức"
        body="Bạn đang đăng nhập bằng tài khoản học viên. Hãy đổi sang tài khoản tổ chức đã tạo lượt chạy thử."
        actions={
          <>
            <Button
              title="Đổi tài khoản"
              onPress={() => void setPendingHandoffCode(code).then(signOut)}
            />
            <Button title="Hủy" variant="secondary" size="sm" onPress={leave} />
          </>
        }
      />
    );
  if (view === 'invalid' || (!!error && !busy))
    return (
      <StateScreen
        icon={X}
        tone="danger"
        ribbon={retryable ? 'Mất kết nối' : 'Mã không hợp lệ'}
        title={retryable ? 'Chưa nhận được phản hồi' : 'Mã bàn giao đã dùng, hết hạn hoặc bị thu hồi'}
        body={
          view === 'invalid'
            ? 'Mã chạy thử không hợp lệ hoặc bị thiếu. Hãy tạo mã mới trên web rồi quét lại.'
            : retryable
              ? 'Thử lại ngay trên phiên đăng nhập này để kiểm tra lượt cũ.'
              : error
        }
        actions={
          <>
            <Button title="Quét mã khác" icon={ScanLine} onPress={rescan} />
            {view === 'redeem' && (
              <Button
                title="Thử lại"
                variant="secondary"
                size="sm"
                onPress={() => setAttempt((value) => value + 1)}
              />
            )}
            <Button title="Đăng xuất" variant="ghost" onPress={() => void signOut()} />
          </>
        }
      />
    );
  return (
    <StateScreen
      icon={RefreshCw}
      tone="info"
      ribbon="Đang nhận lượt chạy thử"
      title="Đang xác nhận mã bàn giao…"
      body="Vui lòng chờ trong giây lát."
    />
  );
}

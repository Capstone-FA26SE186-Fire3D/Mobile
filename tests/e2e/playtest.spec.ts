import { expect, test } from '@playwright/test';

const code = 'z'.repeat(43);
const id = '11111111-1111-4111-8111-111111111111';
const owner = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'owner@example.test',
  fullName: 'Owner',
  role: 'OrganizationUser',
  organizationId: '33333333-3333-4333-8333-333333333333',
};
const status = {
  id,
  buildingId: '44444444-4444-4444-8444-444444444444',
  revisionId: '55555555-5555-4555-8555-555555555555',
  scenarioVersionId: '66666666-6666-4666-8666-666666666666',
  status: 'Created',
  runtimeVersion: null,
  package: {
    artifactId: '77777777-7777-4777-8777-777777777777',
    validationRunId: '88888888-8888-4888-8888-888888888888',
    packageHash: 'a'.repeat(64),
    manifestHash: 'b'.repeat(64),
    buildTarget: 'Android',
    protocolVersion: '1',
    manifestSchemaVersion: '1',
  },
  grant: null,
  acknowledgedSequence: 0,
  boundToMobile: true,
  launchSession: true,
  recovery: { canStart: true, canReissueGrant: false, canSync: false, canCancel: true },
  completion: null,
};

test('OrganizationUser redeems handoff after login and stays in playtest only', async ({
  page,
}) => {
  let redeemed = 0;
  await page.route('**/api/auth/login', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ accessToken: 'org-access', refreshToken: 'org-refresh', user: owner }),
    }),
  );
  await page.route('**/api/playtests/handoffs/redeem', async (route) => {
    redeemed++;
    expect(route.request().postDataJSON()).toEqual({ code });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(status),
    });
  });
  await page.route(`**/api/playtests/${id}`, async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(status),
    }),
  );

  await page.goto(`/playtest/handoff?code=${code}`);
  await page.getByRole('button', { name: 'Đăng nhập và nhận lượt chạy thử' }).click();
  await page.getByRole('textbox', { name: 'Email' }).fill(owner.email);
  await page.getByLabel('Mật khẩu', { exact: true }).fill('StrongPassword12!');
  await page.getByRole('button', { name: 'Vào game', exact: true }).click();
  await expect(page.getByText('Chưa bắt đầu', { exact: true })).toBeVisible();
  // Prepare comes first and never uses Trial; without Unity (web) nothing can be downloaded or started.
  await expect(page.getByText(/Không dùng lượt thử/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tải và kiểm tra gói' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Bắt đầu chạy thử' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Mở tài khoản' })).toHaveCount(0);
  expect(redeemed).toBe(1);
});

test('OrganizationUser without a playtest scans the Web handoff QR in the app', async ({
  page,
}) => {
  let redeemed = 0;
  await page.route('**/api/auth/login', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ accessToken: 'org-access', refreshToken: 'org-refresh', user: owner }),
    }),
  );
  await page.route('**/api/playtests/handoffs/redeem', async (route) => {
    redeemed++;
    expect(route.request().postDataJSON()).toEqual({ code });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(status),
    });
  });
  await page.route(`**/api/playtests/${id}`, async (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) }),
  );

  await page.goto('/login');
  await page.getByRole('textbox', { name: 'Email' }).fill(owner.email);
  await page.getByLabel('Mật khẩu', { exact: true }).fill('StrongPassword12!');
  await page.getByRole('button', { name: 'Vào game', exact: true }).click();
  await expect(page.getByText(/Mở tab Chạy thử trên web/)).toBeVisible();
  await page.getByRole('button', { name: 'Quét mã bàn giao' }).click();

  await expect(page.getByText('Nhập mã bàn giao')).toBeVisible();
  const field = page.getByRole('textbox', { name: 'Đường dẫn hoặc mã bàn giao' });
  // A Building QR is not a handoff: refused before any request.
  await field.fill(`https://fet3d.io.vn/qr/${code}`);
  await page.getByRole('button', { name: 'Nhận lượt chạy thử' }).click();
  await expect(page.getByText(/mã QR công trình dành cho học viên/)).toBeVisible();
  expect(redeemed).toBe(0);

  await field.fill(`fet3d://playtest/handoff?code=${code}`);
  await page.getByRole('button', { name: 'Nhận lượt chạy thử' }).click();
  await expect(page.getByText('Chưa bắt đầu', { exact: true })).toBeVisible();
  expect(redeemed).toBe(1);
});

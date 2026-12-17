---
title: "Kiểm chứng suất học viên trên Android"
description: "Học viên biết khi nào được tính suất, vì sao không bắt đầu được và cần làm gì tiếp theo."
status: pending
priority: P1
issue: 130
branch: plan/issue-130-seat-verification
tags: [review-3, mobile]
created: 2026-12-17
---

# Kiểm chứng suất học viên trên Android

[Mobile #130](https://github.com/Capstone-FA26SE186-Fire3D/Mobile/issues/130) · Review 3 · Góp ý 8, 12, 16, 20 · develop `e3b3729`

Học viên biết khi nào được tính suất, vì sao không bắt đầu được và cần làm gì tiếp theo.

**Điều kiện thực hiện.** Dùng tài khoản thử và quyền dịch vụ có thể đối chiếu với BE #257. Không thay đổi giá, runtime hay cách chấm.

## Phases

| # | Phase | Status |
|---|---|---|
| 1 | [Ghi số suất theo thao tác](./phase-01-start.md) | Pending |
| 2 | [Thử lỗi và phục hồi phiên](./phase-02-verify.md) | Pending |

## Tiêu chí nghiệm thu

- [ ] Đo số suất BE trước và sau các bước quét, xem, tải, bắt đầu lần đầu và bắt đầu lại cùng quyền. Số dự kiến tăng lần lượt 0, 0, 0, 1, 0 với học viên mới.
- [ ] Thử cùng tài khoản trên hai máy, mất mạng lúc bắt đầu, học viên đã có suất khi gói đầy, học viên mới khi hết suất và quyền đã hết hạn. Giữ BE làm nguồn quyết định.
- [ ] Phân biệt lỗi mạng, hết suất, hết hạn và thiếu quyền. Kiểm tra trên Android với tài khoản thử. Chỉ sửa thông báo nếu phát hiện chênh lệch so với hợp đồng đã chốt.

## Căn cứ và giới hạn

Trên `develop` tại `e3b3729`, `app/training/[trainingId].tsx` dòng 596 đã giải thích bước chuẩn bị và tải gói. Dòng 473–474 và `src/features/training/session-contract.ts` dòng 282 đã xử lý hết suất. Cần kiểm chứng hành vi tích hợp trước khi đề xuất thay đổi giao diện.

Không đổi cầu nối Unity, bản runtime, gameplay, cách chấm hoặc chính sách phí. Không gộp lỗi đồng bộ kết quả Mobile #124 vào việc này.

## Validation Log

Ngày 17/12/2026, chủ dự án xác nhận tạo issue theo bản dự thảo, lập kế hoạch cho sáu repo và hoãn gameplay. Kế hoạch chỉ mô tả công việc, chưa có kết quả chạy sản phẩm.

### Verification Results

Đã so nội dung với issue, phiên bản nguồn, đường dẫn từng tệp, phạm vi ngoài gameplay và tiêu chí của cả hai giai đoạn. Có thể bắt đầu đối chiếu. Các phép đo thật là điều kiện nghiệm thu sau này.

## Red Team Review

**Giai đoạn 2.** Test thông báo LEARNER_LIMIT_REACHED không chứng minh có hoặc không cấp suất trên máy chủ. Căn cứ tại `tests/training.test.mjs:299`. Ghi riêng mã phản hồi chuẩn bị, tải gói và bắt đầu, so với số đã cấp từ BE. Phân biệt yêu cầu bị từ chối trước khi start với start thành công nhưng máy chưa nhận phản hồi.

Giữ điều kiện thử Android riêng, tách hoàn toàn với kết quả chạy Node.

**Kiểm tra dữ liệu trong giai đoạn 2.** Đổi tài khoản trước khi phản hồi bắt đầu học quay về. Không dùng quyền hoặc thông báo của tài khoản cũ cho người mới. Không lưu thông tin đăng nhập trong log thử.

### Whole-Plan Consistency Sweep

Đã đọc lại plan.md, phase-01-start.md và phase-02-verify.md. Đã đối chiếu liên kết, thứ tự, trách nhiệm và ranh giới dữ liệu giữa hai giai đoạn. Không phát hiện mâu thuẫn giữa các tệp. Các kết quả chưa đo không được tính là đã đạt.

## Quyết định còn mở

Không có quyết định bổ sung để bắt đầu đối chiếu. Khi thiếu dữ liệu hoặc hợp đồng phụ thuộc, dừng tại điều kiện đã ghi trong từng giai đoạn.

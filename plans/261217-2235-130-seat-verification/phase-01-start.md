---
phase: 1
title: "Ghi số suất theo thao tác"
status: pending
priority: P1
dependencies: []
---

# Ghi số suất theo thao tác

## Mục tiêu

Đối chiếu thông báo Android với quyền dịch vụ và bản ghi do BE quản lý.

Dùng tài khoản thử và quyền dịch vụ có thể đối chiếu với BE #257. Không thay đổi giá, runtime hay cách chấm.

## Tệp cần đối chiếu

- `app/training/[trainingId].tsx`
- `src/features/training/session-contract.ts`
- `tests/training.test.mjs`

## Công việc

- [ ] Cố định phiên bản Android và BE, múi giờ, một học viên mới, một học viên đã có suất và hai quyền thử độc lập. Ghi số ban đầu ở BE, bảo đảm không có lượt dùng ngoài ca thử.
- [ ] Quét, xem, tải, bắt đầu lần đầu rồi học lại cùng quyền. Chụp số trước và sau từng bước từ phía BE. Dự kiến thay đổi lần lượt 0, 0, 0, 1, 0. Thử lại cùng người ở công trình có quyền khác.
- [ ] Đối chiếu thông báo hiện tại tại màn chuẩn bị, phản hồi lúc start và thông báo hết suất. Ghi mã phản hồi và thời điểm, ẩn mã QR và định danh cá nhân. Không cộng hoặc trừ suất ở máy.


<!-- Red team -->
Theo package.json dòng 13, pnpm test chỉ gọi bộ kiểm thử Node. Để nghiệm thu phải lưu phiên bản APK, thiết bị Android, mã môi trường BE và DB thử đã ẩn thông tin truy cập, cùng bằng chứng tại máy.

## Kiểm tra và điều kiện hoàn tất

Chạy `ak host gate -- pnpm test` và thực hiện ma trận trên Android với BE thử. Không tính ca bị chặn do thiết bị hoặc dịch vụ là đạt.

## Giới hạn và xử lý khi có sai lệch

Không đổi cầu nối Unity, bản runtime, gameplay, cách chấm hoặc chính sách phí. Không gộp lỗi đồng bộ kết quả Mobile #124 vào việc này.

Chỉ sử dụng môi trường và dữ liệu thử được phép. Lưu kết quả đã ẩn danh theo mã ca, phiên bản, dự kiến, thực tế, người thử và ngày. Đánh dấu rõ ca chưa chạy.

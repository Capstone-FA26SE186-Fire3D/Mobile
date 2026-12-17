---
phase: 2
title: "Thử lỗi và phục hồi phiên"
status: pending
priority: P1
dependencies: [1]
---

# Thử lỗi và phục hồi phiên

## Mục tiêu

Chứng minh việc thử lại không tiêu hao thêm suất, phân biệt thông báo khi có sai lệch thực tế.

Chỉ bắt đầu khi có kết quả đối chứng của giai đoạn 1. Dùng tài khoản thử và quyền dịch vụ có thể đối chiếu với BE #257. Không thay đổi giá, runtime hay cách chấm.

## Tệp cần đối chiếu

- `app/training/[trainingId].tsx`
- `src/features/training/session-contract.ts`
- `tests/training.test.mjs`

## Công việc

- [ ] Mô phỏng mất phản hồi ngay sau khi BE chấp nhận start. Mở lại đúng phiên và kiểm tra số đã cấp. Dùng cùng tài khoản trên hai máy và hai tài khoản tranh suất cuối. Phân biệt quyền mở phiên và số suất thực cấp.
- [ ] Thử quyền hết hạn đúng mốc, thiếu quyền, mất mạng, người đã có suất và người mới khi gói đầy. Chỉ sửa ánh xạ lỗi hoặc thông báo khi có bằng chứng tái hiện. Cùng BE xác định nguyên nhân nếu số suất sai.
- [ ] So nội dung với Docs #143 và FE #321. Ghi chênh lệch và ảnh đã ẩn danh. Kết thúc bằng báo cáo nếu nội dung đã phù hợp. Không mở rộng sang đồng bộ kết quả.


<!-- Red team -->
Ghi riêng mã phản hồi chuẩn bị, tải gói và bắt đầu, so với số đã cấp từ BE. Phân biệt yêu cầu bị từ chối trước khi start với start thành công nhưng máy chưa nhận phản hồi.


<!-- Red team -->
Đổi tài khoản trước khi phản hồi bắt đầu học quay về. Không dùng quyền hoặc thông báo của tài khoản cũ cho người mới. Không lưu thông tin đăng nhập trong log thử.

## Kiểm tra và điều kiện hoàn tất

Chạy `ak host gate -- pnpm typecheck` và `ak host gate -- pnpm test` nếu có sửa. Android phải không cấp trùng, không cho vượt giới hạn và không gọi lỗi mạng là hết suất.

## Giới hạn và xử lý khi có sai lệch

Nếu số đã dùng tăng bất thường, dừng ca, giữ dữ liệu đối chứng ở BE, không tự bù suất. Hoàn nguyên riêng thay đổi hiển thị và không thay khóa runtime.

Chỉ sử dụng môi trường và dữ liệu thử được phép. Lưu kết quả đã ẩn danh theo mã ca, phiên bản, dự kiến, thực tế, người thử và ngày. Đánh dấu rõ ca chưa chạy.

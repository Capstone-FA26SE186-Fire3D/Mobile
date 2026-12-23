# Kiểm tra Mobile #132 trên Android

Ứng dụng dùng cùng hợp đồng Playtest cho gói ReleasePackage trước phát hành và phiên PlaytestPackage đã cấp trước đây. BE chọn gói theo phiên bản và lần QA, cấp quyền độc lập với Học viên. Không cần dựng thêm gói thử. Cần BE #259 để chạy với gói mới.

| Trường | Đối chiếu |
|---|---|
| id của lượt thử | Bằng playtestId trong grant, khác mã phiên Học viên |
| scenarioVersionId | Bằng phiên bản trên web và trong grant. Trên Mobile dùng cho khóa cache kèm manifestHash. Khi đã phát hành, Học viên dùng releaseId do BE cấp nên có thể tải lại cùng nội dung |
| buildingId và revisionId | Không đổi khi tải, trước start và sau khi nhận grant. Kiểm tra với manifest khi tệp khai báo trường tương ứng |
| artifactId và validationRunId | Khớp gói đạt QA trên web, phản hồi trạng thái và grant. BE phải trả hai trường cho cả phiên cũ |
| manifestHash và packageHash | So cả hai với grant. Xác minh SHA-256 của manifest và từng tệp, kể cả khi URL thay đổi |
| actorId, launchSession và generation | Người mở đúng tài khoản, đúng phiên đăng nhập, trạng thái Launching và generation còn hiệu lực |
| runtimeVersion, protocolVersion và manifestSchemaVersion | Kiểm tra theo runtime nhúng hiện hành và Android |

## Các bước sau khi bật môi trường thử

1. Mỗi IFC ghi mã kịch bản, phiên bản, revision, job, artifact, QA và hai hash. Chọn hai IFC có quyền dùng, gồm một tòa ba tầng. Ghi phiên bản Android, thiết bị, APK và Unity. Không chụp mã QR, token hoặc đường dẫn ký.
2. Mở 2D trước và trong lúc dựng. Xác minh chỉ tạo một ReleasePackage. Sau QA, dùng tài khoản Tổ chức quét QR thử, thử lúc chưa đăng nhập và sau đăng nhập. Từ chối sai tài khoản, sai tổ chức, Học viên, mã hết hạn, bị thu hồi, phiên web đã đăng xuất trước khi đổi mã và mã đã dùng trên phiên khác.
3. Mất phản hồi khi đổi QR thì thử lại từ cùng phiên Mobile, chỉ nhận lượt cũ. Tải và kiểm tra gói chưa dùng Trial. Đổi tài khoản khi đang tải hoặc thu hồi quyền trước start phải chặn mở. Chỉ start hợp lệ mới tính lượt theo chính sách BE. Tắt mạng sau start để kiểm tra phục hồi cùng khóa và không tự mở lại.
4. Kiểm tra xác nhận Launched đúng hạn theo máy chủ. Mất xác nhận thì giữ dữ liệu, gửi lại cùng generation. Chỉ cấp lại khi BE cho phép. Ở Running ngắt mạng, hoàn thành, mở lại ứng dụng và xác minh một kết quả thử đúng chủ. Đổi tài khoản giữa hai lô sự kiện phải dừng gửi.
5. So sánh camera, chuyển tầng, cửa, vật cản và đường đi với Unity #179. Thử lại một phiên cũ. Trước phát hành, Học viên không mở được kể cả khi có tệp cache. Sau phát hành trên môi trường thử, dùng QR công trình với tài khoản Học viên đúng quyền. Đối chiếu cùng artifact và hash, tính suất theo Mobile #130, không trộn điểm hoặc sự kiện chạy thử.

Chưa xác nhận thực tế các bước này trên máy chủ và thiết bị. Kết quả kiểm thử giả lập chỉ kiểm tra hành vi của client.

## Hợp đồng BE #259 trên Mobile (#132)

- `package.packageSource` trong trạng thái lượt thử: `ReleasePackage` (gói phát hành đạt QA, dùng lại cho chạy thử của Tổ chức) hoặc `PlaytestPackage` (gói thử riêng, lượt cũ). Thiếu trường thì coi là `PlaytestPackage`. Giá trị lạ bị từ chối (`PACKAGE_SOURCE_UNKNOWN`). Mobile không chọn, không gửi mã gói và không dựng gói.
- Màn chạy thử hiện thẻ "Gói đang chạy thử": loại gói, mã gói (artifact), lần QA, hash gói, hash manifest, phiên bản kịch bản, runtime. Dùng làm bằng chứng khi so với web, Unity #179 và gói Học viên sau phát hành. Thẻ không chứa URL, mã QR hay token.
- Gói đã tải và kiểm tra phải trùng gói ghim ngay trước `/start` hoặc "Thử mở lại". Khác thì báo `PLAYTEST_PACKAGE_CHANGED`, bỏ gói đã tải, không gọi BE, không dùng Trial.
- Grant của `/start` phải cùng loại gói với lượt thử. `/launch-grants` của BE #259 chưa trả `packageSource` (API mặc định `PlaytestPackage`), nên khi cấp lại chỉ đối chiếu artifact và hash. Grant ghi `ReleasePackage` cho lượt `PlaytestPackage` luôn bị từ chối.
- Thông báo riêng cho `PLAYTEST_PACKAGE_QA_NOT_PASSED`, `PLAYTEST_PACKAGE_STALE`, `PLAYTEST_PACKAGE_MISMATCH`, `PACKAGE_METADATA_MISMATCH`, `PLAYTEST_PACKAGE_REVOKED`, 403 (tài khoản học viên) và 404 (tổ chức khác). Mọi lỗi đều dừng ở lượt thử: Unity chỉ mở với `kind: "Playtest"`, không chuyển sang phiên học.

# PhongCut Studio (PromptCut Studio)

Trình dựng video AI kiểu CapCut chạy trực tiếp trên máy local, tối ưu cho **TikTok / YouTube Shorts / Reels Form 4:3 Viral**.

## Tính năng nổi bật
- **Phụ đề Karaoke Siêu tốc Offline (`faster-whisper` + CTranslate2 `int8`):**
  - Model mặc định `small.en` (hỗ trợ thêm `base.en`, `small`, `medium.en`), chạy CPU `int8` nhẹ RAM, không cần API Key.
  - `word_timestamps=True` + `BatchedInferencePipeline` đổ tiến độ & phụ đề trực tiếp theo thời gian thực.
  - Tự động tạo phụ đề **ASS Karaoke** đổi màu từng từ, căn gọn 1–2 dòng bên trong khung 4:3, không tràn mép.
- **Render video siêu tốc bằng GPU NVIDIA (`FFmpeg NVENC` đa luồng):**
  - Chia luồng song song (tùy chọn 1–6 luồng NVENC) tận dụng ~70–80% GPU RTX + ghép trực tiếp phụ đề `.ass` Karaoke.
  - Hỗ trợ **chọn từng Part / Clip / khoảng thời gian** để xuất (tự động đổi chữ `PART X`).
  - Hỗ trợ **nhập tay tốc độ riêng cho từng Part** (`0.25x` – `4.0x`), tự giữ tông giọng (`atempo`) & đồng bộ phụ đề ASS, giữ nguyên tốc độ nhạc nền (BGM).
- **Kho Template & Form 4:3 tùy biến:**
  - Sửa trực tiếp Title Top, Title Bottom, màu chữ, màu Highlight (`*từ khóa*`), phông chữ cao hẹp (**Anton**, **Bebas Neue**, **Oswald**, **Bangers**, **Impact**, **Montserrat**), kiểu **Vàng bóng đỏ 3D**, **Trắng cao viền đen**, **Hộp trắng**, **Viên thuốc**.
  - Gửi ảnh mẫu / mô tả để AI tự phân tích & tạo Template mới và lưu vào kho riêng.
- **Hiệu ứng Blur nền 2 lớp & Trình phát kiểu CapCut PC:**
  - Fit mode `Cover`, `Contain`, `Blur nền` (nền ngoài blur tối mịn + khung 4:3 blur sáng mượt).
  - Thu phóng khung xem trước (`50%`–`200%`, cuộn chuột, kéo pan), khung an toàn TikTok, Toàn màn hình.
- **Timeline kéo cắt thủ công & AI cắt nhiều Part:**
  - Kéo tua mượt, kéo 2 đầu clip để cắt tay, cắt trái (`Q`), cắt phải (`W`), tách (`S`).
  - Nhiều ô AI cắt đồng thời nhiều Part theo phút (`mm:ss`) & khớp cuối câu phụ đề, cắt đoạn im lặng, lọc theo từ khóa sub.
- **Ô Nhạc nền (BGM) riêng:** kéo thả MP3/WAV/M4A, chỉnh âm lượng mặc định 20%, tự lặp lại khớp độ dài video.

## Cài đặt & Chạy
1. Cài đặt **Node.js 20+**.
2. Chạy `Cai_Dat.bat` (cài tự động Python 3.11 + `faster-whisper`) và đặt `ffmpeg.exe`, `ffprobe.exe` vào thư mục `bin\` (nếu chưa có trong PATH).
3. Mở `Mo_PromptCut.bat` (hoặc chạy `node server.mjs`) và truy cập `http://127.0.0.1:3456`.

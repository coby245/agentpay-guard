# Race Updates video #1 script (≤2 min, Vietnamese voice + EN subtitles)

Bounty: Superteam Vietnam — Build Station: Winter Challenge | Race Updates.
Rules recap: ≤2 min, VI or EN with subtitles, post on X/LinkedIn/Facebook tagging
@SuperteamVN + @solana, hashtags #WinterChallenge #RaceUpdates, submit link on
Superteam Earn. Judged on progress/learning/reflection — views do not count.
Must attend ≥1 Winter Challenge workshop (online OK) or register product with STVN.

Angle for video #1: "Ngày đầu build ví AI agent có hạn mức chi tiêu" — honest starting
point, what inspired it, first real testnet transaction, one lesson. Screen recording
of dashboard + terminal, face optional.

## Script (VI voiceover, ~1:45)

**0:00–0:15 — Hook / inspiration**
"Mình đang build một thứ hơi ngược đời: một cái ví cho AI agent, nhưng là ví có *hạn mức
tiêu vặt*. Vì agent mà cầm ví không giới hạn thì một vòng lặp lỗi là bay sạch tiền."
*EN sub: I'm building a wallet for AI agents — with an allowance. An agent with an
unlimited wallet can drain it in one buggy loop.*

**0:15–0:40 — What I'm building**
"AgentPay Guard: chủ ví đặt 4 luật — trần mỗi giao dịch, trần mỗi ngày, danh sách ví
được phép nhận, và khoản lớn thì người phải duyệt. Agent muốn trả tiền dịch vụ thì
phải qua bộ lọc này trước khi ký."
*EN sub: AgentPay Guard: per-transaction cap, daily cap, destination allowlist, and
human approval for large payments. Every payment passes the policy check before signing.*

**0:40–1:15 — Real progress (show, don't tell)**
[Screen: click Buy data → tx hash → explorer]
"Hôm nay nó chạy thật trên Stellar testnet: agent tự trả 1.5 XLM mua một lượt gọi API,
bên bán kiểm chứng giao dịch trên chuỗi rồi mới trả dữ liệu. Thử trả 50 XLM thì bị chặn
ngay, trả cho ví lạ cũng bị chặn — không có chữ ký nào được tạo ra."
*EN sub: Today it runs for real on Stellar testnet: the agent pays 1.5 XLM for an API
call, the merchant verifies on-chain before releasing data. A 50 XLM payment and a
stranger wallet are both blocked — nothing gets signed.*

**1:15–1:40 — Lesson / stuck point**
"Bài học ngày đầu: phần khó không phải là gửi tiền — Stellar gửi rất nhanh. Phần khó là
chứng minh khoản thanh toán đó đúng là cho hóa đơn này, và không dùng lại được lần hai.
Mình giải bằng mã nonce trong memo và kiểm chứng trên Horizon."
*EN sub: Day-one lesson: sending money is easy. Proving a payment belongs to one
invoice — and can't be replayed — is the hard part. Memo nonce + Horizon verification
solved it.*

**1:40–1:55 — Next step**
"Tiếp theo: tham gia workshop của Winter Challenge, hoàn thiện dashboard và quay tiếp
hành trình tới hạn nộp cuối tháng này. Hẹn gặp ở update số 2."
*EN sub: Next: join a Winter Challenge workshop, polish the dashboard, and keep
shipping. See you in update #2.*

## Caption draft (X/Facebook)
Ngày 1 build AgentPay Guard — ví "tiêu vặt" cho AI agent: trần giao dịch, trần ngày,
allowlist, khoản lớn người duyệt. Hôm nay agent đã tự trả 1.5 XLM testnet mua API call,
khoản 50 XLM và ví lạ đều bị chặn trước khi ký. Bài học: chống replay mới là phần khó.
@SuperteamVN @solana #WinterChallenge #RaceUpdates

## Checklist before posting
- [ ] Attend ≥1 online Winter Challenge workshop; note session name + date for the Earn entry
- [ ] Burn EN subtitles into the video (AI-assisted subtitles are allowed)
- [ ] Post publicly, tag @SuperteamVN + @solana, hashtags above
- [ ] Submit first video link on Superteam Earn immediately; add later updates to same entry
- [ ] Keep post accessible until winners announced (by 22 Jan 2027)

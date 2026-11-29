# MendTrack Marketing Playbook

Dokumen operasional pemasaran praktis untuk memperkenalkan **MendTrack** ke bengkel reparasi denim, vermak, tailor custom, serta brand raw denim. Seluruh materi di bawah hanya merujuk pada fitur nyata yang sudah berjalan di MendTrack tanpa statistik fiktif dan tanpa data rahasia/kredensial.

- **URL Publik Utama (Trial 14 Hari):** `https://mendtrack.vercel.app`
- **Halaman Panduan Interaktif:** `https://mendtrack.vercel.app/guide`
- **Halaman Produk Gumroad (Live):** `https://brkhdenim.gumroad.com/l/mendtrack-pro`
- **Harga Flat MendTrack Pro:** `$9/bulan` atau `$90/tahun` (hemat 2 bulan) via Gumroad; referensi lokal Indonesia `Rp145.000/bulan` atau `Rp1.450.000/tahun` via Transfer Bank / QRIS.

---

## 1. Peta Funnel Singkat: Kapan Membagikan URL Utama vs Gumroad

Jangan membagikan dua tautan sekaligus di tempat yang sama agar calon pengguna tidak bingung harus klik yang mana. Pilih satu tautan utama sesuai konteks:

| Situasi / Kanal | Tautan yang Dibagikan | Tujuan & Alasan |
| :--- | :--- | :--- |
| **Bio Instagram / TikTok / YouTube / WhatsApp Business** | `https://mendtrack.vercel.app` | Pintu utama untuk mencoba **Trial Penuh 14 Hari tanpa kartu kredit**. Pemilik bengkel bisa melihat pratinjau alur kerja, harga transparan, lalu daftar di `/admin?mode=register`. |
| **DM Outreach ke bengkel Indonesia & global (kontak pertama)** | `https://mendtrack.vercel.app` | Friksi paling rendah. Orang jarang langsung membayar sebelum mencoba di alur kerjanya sendiri. |
| **Follow-up setelah bengkel daftar / minta cara pakai** | `https://mendtrack.vercel.app/guide` | Membantu mereka menyelesaikan Checklist 5 Menit Pertama (Pengaturan Toko, Order tes + QR Tag, cek `/t/slug`, Visual Repair Quote, undang Staff). |
| **Katalog Gumroad Discover, listing indie tool global, atau pembeli internasional yang siap langsung bayar** | `https://brkhdenim.gumroad.com/l/mendtrack-pro` | Memanfaatkan ekosistem pencarian Gumroad dan pembayaran kartu/PayPal. Pembeli menerima **License Key** langsung di email struk Gumroad untuk ditempel di menu **Langganan** pada `/admin`. |
| **Konversi Trial ke Pro (Bengkel Global)** | Tombol **Upgrade** di `/admin` (menu `Langganan`) atau `https://brkhdenim.gumroad.com/l/mendtrack-pro` | Pembayaran bulanan (`$9/bln`) atau tahunan (`$90/thn`) aktif otomatis lewat webhook Gumroad atau via copy-paste License Key. |
| **Konversi Trial ke Pro (Bengkel Indonesia tanpa kartu kredit)** | Halaman `https://mendtrack.vercel.app/contact` atau WhatsApp dukungan dari menu `Langganan` | Transfer Bank lokal / QRIS (`Rp145.000/bln` atau `Rp1.450.000/thn`), aktivasi manual dan tercatat resmi di riwayat invoice akun Owner. |

### Alur Ringkas Funnel

```text
Konten Video Pendek / DM Personal / Gumroad Discover
        |
        v
[1] Pintu Utama: https://mendtrack.vercel.app (Daftar Trial 14 Hari tanpa kartu)
        |
        v
[2] Onboarding 5 Menit: https://mendtrack.vercel.app/guide
    (Setup toko -> Order tes + QR Tag -> Cek /t/slug -> Quote pin foto -> Undang Staff)
        |
        v
[3] Aktivasi MendTrack Pro ($9/bln, $90/thn, atau Rp145rb/bln QRIS lokal)
    - Jalur Global: Gumroad Checkout / License Key
    - Jalur Indonesia: Transfer Bank / QRIS
        |
        v
[4] Retensi & Rasa Aman: Jaminan Zero-Lockout Read-Only (masa tenggang 3 hari;
    data order, kas, pelanggan, & /t/slug tidak dihapus meski langganan sempat jeda)
```

---

## 2. Tiga Skrip Video Pendek (30-60 Detik: IG Reels / TikTok / YouTube Shorts)

**Catatan produksi sebelum merekam:**
- Gunakan format vertikal `9:16` (rekam layar HP langsung atau layar desktop yang di-crop rapi pada area kerja).
- Pakai data demo yang realistis (nama toko demo, nomor tiket demo, tanpa mengekspos nomor WhatsApp atau data pribadi pelanggan asli).
- Jaga tempo cepat di 3 detik pertama (langsung tunjukkan masalah bengkel + layar nyata MendTrack).

---

### Video 1: Visual Repair Intake (Pin Foto -> Estimasi -> Disetujui Online)
- **Target durasi:** 40-50 detik
- **Sudut masalah:** Chat panjang di WhatsApp hanya untuk menebak titik sobek celana dan kesepakatan harga sebelum paket dikirim.

| Detik | Adegan Layar yang Direkam | Teks Overlay (9:16) |
| :--- | :--- | :--- |
| `00-05` | Tampilan chat teks panjang / foto celana sobek tanpa penanda (atau langsung buka tab **Minta Estimasi** di `/t/slug` pada HP). | **Capek nebak titik sobek lewat chat WA?** |
| `05-15` | Pelanggan unggah foto raw denim di `/t/slug`, ketuk area selangkangan untuk pasang **Pin #1** ("Blowout kanan") dan ujung kaki untuk **Pin #2** ("Chainstitch hem 3 cm"), lalu tekan Kirim. | **Pelanggan tinggal klik titik rusak langsung di foto.** |
| `15-28` | Pindah ke layar `/admin` -> menu **Permintaan Quote** (terlihat badge angka permintaan baru). Buka pin foto, isi rincian biaya per titik (mis. Darning Rp85.000 + Chainstitch Hem Rp65.000), klik kirim tautan persetujuan. | **Admin lihat pin foto & kirim rincian harga 1 klik.** |
| `28-38` | Kembali ke tampilan tautan publik di HP pelanggan -> pelanggan lihat total estimasi lalu klik **Setujui Estimasi**. | **Pelanggan setujui estimasi online sebelum kirim celana.** |
| `38-45` | Kembali ke `/admin` -> order resmi langsung muncul otomatis di daftar **Order** lengkap dengan foto pin dan rincian biaya. Tampilkan URL `mendtrack.vercel.app`. | **Begitu disetujui, langsung jadi Order resmi otomatis. Coba gratis 14 hari.** |

- **Voiceover (ID):**
  > "Masih sering salah paham sama pelanggan soal titik sobek celana di chat WA? Di MendTrack, kirim aja link `/t/slug` bengkel Anda. Pelanggan cukup buka tab Minta Estimasi, unggah foto celana, lalu klik langsung titik yang rusak buat pasang pin bernomor. Di panel Admin, Anda tinggal cek fotonya, isi rincian biaya perbaikan, dan kirim link estimasi. Begitu pelanggan klik setuju secara online, order resmi langsung terbuat otomatis lengkap sama fotonya. Coba gratis 14 hari tanpa kartu kredit di mendtrack.vercel.app."
- **Voiceover (EN):**
  > "Still guessing where the tear is from blurry DMs? With MendTrack, share your workshop's `/t/slug` link. Your customer opens Request Estimate, uploads a photo of their jeans, and taps numbered pins right onto each damaged spot. Inside Admin, you review the pins, enter itemized pricing, and send an online approval link. As soon as they tap Approve, MendTrack automatically creates the official order with every photo attached. Try it free for 14 days at mendtrack.vercel.app."
- **CTA:**
  - ID: `Mulai Trial 14 Hari tanpa kartu kredit di mendtrack.vercel.app`
  - EN: `Start your 14-day free trial (no card required) at mendtrack.vercel.app`

---

### Video 2: QR Tag 58mm & Mail-In Tracking (`/t/slug` Tanpa Instal Aplikasi)
- **Target durasi:** 35-45 detik
- **Sudut masalah:** Bengkel kewalahan balas chat "celana saya sudah sampai mana?" dan tag kertas tulisan tangan sering hilang atau susah dicari.

| Detik | Adegan Layar yang Direkam | Teks Overlay (9:16) |
| :--- | :--- | :--- |
| `00-06` | Rekam tumpukan celana denim / nota kertas di meja kerja, lalu potong cepat ke tombol **Cetak QR Tag** di `/admin` (pilih **Thermal 58mm**). | **Berhenti balas chat "celana saya sampai mana?" satu-satu.** |
| `06-16` | Rekam printer thermal 58mm mencetak QR Tag (atau tampilan pratinjau QR Tag 58mm/80mm/A6 + tombol **Unduh PNG / Kirim via WhatsApp**), lalu tempel tag ke gantungan celana. | **Cetak QR Tag 58mm atau kirim kartu QR PNG ke WA.** |
| `16-26` | Arahkan kamera HP ke QR Tag di celana -> browser langsung membuka detail tiket `/admin?ticket=MND-...`, lalu ubah status ke **Proses** dan isi nomor resi keluar Mail-In. | **Scan QR celana = langsung buka tiket & input resi.** |
| `26-36` | Layar HP pelanggan membuka `/t/slug` tanpa login/instal aplikasi -> tampil progres 4 tahap, foto celana, target selesai, dan tombol salin resi kurir. | **Pelanggan cek progres & resi di /t/slug tanpa instal aplikasi.** |
| `36-42` | Tampilkan kartu penutup dengan URL `mendtrack.vercel.app` dan `/guide`. | **Walk-In & Mail-In rapi dalam satu buku kerja.** |

- **Voiceover (ID):**
  > "Setiap hari dapat chat pelanggan nanya celananya sudah selesai belum? Di MendTrack, tiap order Walk-In maupun Mail-In bisa langsung dicetak jadi QR Tag thermal 58mm, 80mm, A6, atau dikirim sebagai kartu QR PNG lewat WhatsApp. Saat dikerjakan, cukup scan QR di celana pakai kamera HP buat update status dan isi resi kirim balik. Pelanggan tinggal buka link `/t/slug` bengkel Anda tanpa perlu instal aplikasi apa pun. Coba langsung di mendtrack.vercel.app."
- **Voiceover (EN):**
  > "Tired of answering 'is my denim ready yet?' all day? In MendTrack, every Walk-In or Mail-In job prints straight to a 58mm, 80mm, or A6 garment QR tag, or exports as a PNG card for WhatsApp. Scan the tag with your phone camera to jump right to the ticket, update stages, and log return tracking. Your customer checks live progress and tracking numbers at `/t/slug` with zero app downloads. Start your 14-day free trial at mendtrack.vercel.app."
- **CTA:**
  - ID: `Coba cetak QR Tag bengkel Anda gratis 14 hari di mendtrack.vercel.app`
  - EN: `Test garment QR tags & live tracking free for 14 days at mendtrack.vercel.app`

---

### Video 3: Proteksi Bengkel (RBAC Staff + Peringatan Pelunasan)
- **Target durasi:** 40-50 detik
- **Sudut masalah:** Pemilik bengkel ragu memberi akses sistem ke penjahit karena tidak mau omzet/nomor pelanggan bocor, dan kadang celana keburu diambil padahal pelanggan baru bayar DP.

| Detik | Adegan Layar yang Direkam | Teks Overlay (9:16) |
| :--- | :--- | :--- |
| `00-06` | Layar menu **Tim & Peran** di `/admin` menampilkan 3 peran: **Owner**, **Admin**, dan **Staff Produksi**. | **2 proteksi bengkel yang wajib ada saat punya tim.** |
| `06-20` | Split screen atau pindah tab dari akun **Owner** (terlihat menu Kas, Laporan, nominal harga, nomor WA) ke akun **Staff Produksi** (hanya terlihat antrean produksi, status jahit, dan catatan ukuran; tanpa menu Kas, tanpa harga, tanpa nomor HP). | **1. Akun Staff Produksi tidak lihat omzet & nomor WA pelanggan.** |
| `20-34` | Layar Admin membuka order berstatus **DP / Belum Lunas**, lalu mencoba ubah status ke **Selesai / Diambil**. Muncul **Peringatan Pelunasan** otomatis di layar. | **2. Peringatan Pelunasan otomatis sebelum celana diserahkan.** |
| `34-44` | Admin klik lunasi sisa tagihan -> pembayaran langsung masuk buku **Kas**, lalu status berubah ke **Selesai**. Tampilkan URL `mendtrack.vercel.app`. | **Kas tetap aman, tim fokus menjahit. Trial 14 hari.** |

- **Voiceover (ID):**
  > "Kalau bengkel mulai punya tim penjahit dan admin, ada dua hal yang paling rawan: data omzet ikut terlihat semua orang, dan celana keburu diambil padahal baru DP. Di MendTrack, peran Staff Produksi dikunci sampai tingkat database, jadi mereka hanya lihat antrean jahit dan ukuran tanpa nominal uang atau nomor WhatsApp pelanggan. Plus, kalau ada yang ubah status ke Selesai padahal belum lunas, sistem otomatis menahan dengan Peringatan Pelunasan. Bikin operasional bengkel lebih tenang di mendtrack.vercel.app."
- **Voiceover (EN):**
  > "Once you hire sewers or counter staff, two risks show up fast: leaking revenue or customer phone numbers, and handing back jeans that still have an unpaid balance. In MendTrack, Production Staff accounts are restricted down to the database level, showing only the sewing queue and fit measurements with zero pricing or phone numbers. And if anyone marks an unpaid order as Completed, an automatic payment guard catches it before pickup. Protect your bench at mendtrack.vercel.app."
- **CTA:**
  - ID: `Amankan operasional bengkel Anda, mulai Trial 14 Hari di mendtrack.vercel.app`
  - EN: `Set up role-based workshop access with a 14-day free trial at mendtrack.vercel.app`

---

## 3. Template DM Outreach Personal (Santun & Tidak Seperti Spam)

**Aturan kirim agar tingkat balasan baik dan tetap sopan:**
1. Selalu ganti bagian `[...]` dengan pengamatan nyata dari akun mereka (jenis jahitan yang baru diunggah, misalnya darning blowout, chainstitch Union Special, atau pengiriman mail-in).
2. Kirim maksimal 1 pesan singkat per kontak; jangan langsung mengirim tautan harga panjang atau follow-up bertubi-tubi.
3. Jika mereka tertarik, baru kirimkan tautan `/guide` atau tawarkan bantuan setup slug dan layanan.

---

### Template 1: Bengkel Reparasi Denim / Vermak / Tailor di Indonesia (ID)

**Pesan Pertama (IG DM / WhatsApp):**
> Halo kak `[Nama / Nama Bengkel]`, salam kenal. Baru lihat hasil `[contoh pekerjaan terbaru mereka, mis. darning blowout / chainstitch hem]` di feed, rapi banget pengerjaannya.
>
> Izin perkenalkan singkat: saya sedang membangun **MendTrack**, buku kerja web khusus bengkel reparasi denim, vermak, dan jahit custom. Fiturnya fokus ke hal harian bengkel: catat order Walk-In & Mail-In, estimasi perbaikan lewat pin foto, cetak QR Tag 58mm/80mm, simpan catatan ukuran pelanggan, sampai link pelacakan `/t/nama-bengkel` biar pelanggan tidak bolak-balik tanya progres di WA.
>
> Ada **Trial penuh 14 hari gratis tanpa kartu kredit** kalau kakak mau coba-coba di bengkel: `https://mendtrack.vercel.app`
>
> Kalaupun nanti cocok lanjut, paketnya flat (tanpa potongan per order) dan tersedia opsi bayar lokal lewat **transfer bank / QRIS Rp145rb/bln**. Kalau ada waktu dan mau lihat contoh alurnya dulu, boleh banget saya bantu jelaskan singkat ya kak. Terima kasih!

**Follow-up Ringan (opsional, 5-7 hari kemudian jika belum ada balasan, cukup 1 kali):**
> Halo kak `[Nama / Nama Bengkel]`, izin menyapa singkat saja. Kalau kapan-kapan mau coba tes bikin 1 order dan cetak QR tag-nya, panduan 5 menit pertamanya sudah saya rapikan di `https://mendtrack.vercel.app/guide`. Tidak perlu terburu-buru ya kak, semoga antrean bengkelnya selalu lancar!

---

### Template 2: Bengkel Denim / Tailoring Luar Negeri (EN)

**First Message (Instagram DM / Email):**
> Hi `[Name / Workshop Name]`, I just saw your recent `[specific work, e.g., crotch blowout darning / Union Special chainstitch hem]` post, really clean stitch work.
>
> I built a lightweight web ledger specifically for denim repair and alteration shops called **MendTrack**. It is designed around shop-floor routines rather than generic POS software:
> - **Denim Fit Passport** (track raw/unsanforized vs sanforized fabric and pre/post-soak shrinkage for 1-click repeat orders)
> - **Mail-In tracking & printable 58mm/80mm/A6 QR garment tags** with a zero-app `/t/your-shop` status page
> - **Photo-pinned repair quotes** customers approve online before shipping
>
> There is a full **14-day free trial with no credit card required** at `https://mendtrack.vercel.app` (and if you keep using it, it is a flat **$9/month** or **$90/year** via Gumroad with zero per-order fees).
>
> Happy to share a 5-minute walkthrough if helpful, and either way keep up the great craft!

**Optional Gentle Follow-up (once after 5-7 days):**
> Hi `[Name]`, quick note in case you ever want to test it on a sample mail-in job: here is the 5-minute setup guide (`https://mendtrack.vercel.app/guide`). No pressure at all, wishing you a steady week at the bench.

---

### Template 3: Pitch B2B2C ke Brand Raw Denim Lokal (Embed After-Sales Portal `/embed/slug`)

**Pesan Pertama (IG DM / Email ke Founder atau Tim Brand):**
> Halo tim `[Nama Brand Denim]`, salam kenal. Saya mengikuti rilisan `[contoh artikel/koleksi raw denim mereka]` dan senang melihat brand lokal semakin serius menggarap layanan after-sales seperti hem dan reparasi untuk pembelinya.
>
> Saya pembuat **MendTrack** (`https://mendtrack.vercel.app`). Selain untuk bengkel reparasi, MendTrack sekarang sudah punya fitur **Embed After-Sales Portal (`/embed/slug`)** yang bisa ditempel langsung di halaman *Repair / Warranty* website toko brand denim (Shopify, WordPress, Webflow, atau web kustom) lewat satu potongan `<iframe>` dengan whitelist domain resmi.
>
> Alurnya untuk pembeli `[Nama Brand Denim]`:
> 1. Pembeli buka halaman Repair/Garansi di website brand, unggah foto celana, pasang pin titik kerusakan, dan kirim klaim langsung dari situs brand tanpa pindah aplikasi.
> 2. Pengajuan otomatis masuk ke panel admin bengkel/tim produksi dengan label **"Dari Website"** (termasuk opsi **Klaim Garansi Brand** dengan total Rp 0 yang langsung tertaut rapi).
> 3. Pembeli bisa melacak status perbaikan dan nomor resi kembali di kotak embed yang sama.
>
> Kalau tim `[Nama Brand Denim]` berkenan, saya bisa siapkan contoh pratinjau embed memakai alur garansi/hemming kalian dalam 10 menit supaya bisa dilihat langsung tampilannya. Boleh kirim info singkatnya lewat sini atau email? Terima kasih banyak!

---

## 4. Rekomendasi Tag, Kategori & Listing Gumroad Discover

Produk live: `https://brkhdenim.gumroad.com/l/mendtrack-pro` (`$9/month` atau `$90/year`).

### A. Kategori Gumroad Discover
- **Primary Category (utama):** `Software Development` -> `Apps & Software` (atau jika tersedia pada antarmuka kategori terbaru Gumroad: `Business & Money` -> `Small Business` / `Management & Operations`).
- **Tips pemilihan:** Pilih kategori yang paling dekat dengan **Small Business Software / Operations** agar tidak tenggelam di antara template Notion atau aset grafis, karena target pembeli di Gumroad adalah pemilik workshop/brand independen yang mencari tools operasional siap pakai.

### B. Rekomendasi Tag Gumroad (Prioritas 5 Tag Utama)
Gumroad Discover bekerja paling baik dengan **5 tag yang spesifik dan sesuai pencarian nyata** (hindari tag terlalu umum seperti `app` atau `productivity` saja):

1. `denim repair`
2. `tailoring`
3. `alterations`
4. `order tracking`
5. `small business`

**Tag alternatif untuk rotasi/eksperimen bila ingin menguji audiens berbeda:**
- `repair shop`
- `garment`
- `workshop`
- `saas`
- `qr code`

### C. Struktur Judul, Subjudul & Ringkasan Jujur untuk Halaman Gumroad

- **Product Name:** `MendTrack Pro - Workshop Ledger & Order Tracking for Denim Repair & Tailoring`
- **Short Summary (di atas tombol Subscribe):**
  > Flat-rate web workspace for denim repair, alteration, and custom tailoring workshops. Log walk-in & mail-in orders, collect photo-pinned repair quotes, print 58mm/80mm/A6 QR garment tags, store Denim Fit Passports, manage up to 10 team roles (RBAC), and share a live `/t/your-shop` tracker or website `/embed/your-shop` portal.
- **Poin "What's Included" (hanya fitur nyata):**
  - Unlimited monthly Walk-In & Mail-In orders with zero per-order commission
  - Live public customer tracker (`/t/slug`) and embeddable brand after-sales portal (`/embed/slug`)
  - Visual Repair Intake with numbered photo damage pins and online quote approval
  - Printable QR garment tags (Thermal 58mm, 80mm, A6) plus downloadable PNG cards
  - Denim Fit Passport (raw/unsanforized vs sanforized, pre/post-soak specs, 1-click repeat fill)
  - Team RBAC for up to 10 members (Owner, Admin, Production Staff restricted from revenue & phone numbers)
  - Cashbook, Profit/Loss reports, unpaid pickup warnings, loyalty vouchers, and linked warranty claims
  - 5 GB private garment photo storage (signed URLs) and bilingual ID/EN interface with 8 currencies
  - Instant **License Key** included: paste into `Billing` inside `https://mendtrack.vercel.app/admin` to activate immediately
  - **Zero-Lockout Read-Only protection:** your data and `/t/slug` records are never deleted if you pause
- **Catatan Transparan di Deskripsi Gumroad:**
  > Want to test everything first? Start a free 14-day trial with no credit card required at `https://mendtrack.vercel.app`, then return here whenever you are ready to subscribe and activate your License Key.

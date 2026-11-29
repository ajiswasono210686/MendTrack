# Panduan Verifikasi Produksi Google OAuth & Peluncuran Publik MendTrack (Stage 8A)

Dokumen ini menjadi checklist operasional sebelum mempublikasikan Google Sign-In ke mode produksi (Google OAuth Verification) pada project Supabase **`mendtrack_dev`** (`ncobbhceczfpxosgszwz`).

> **Penting:** Jangan menyentuh project Supabase legacy `mendtrack` (`zurtrvuyigwtmyfvrelb`), dan jangan menuliskan client secret OAuth atau API key ke file repository.

---

## 1. Konfirmasi Identitas & Kontak di `js/config.js`

Buka `js/config.js` bagian `SITE_CONFIG` dan pastikan seluruh data berikut sesuai dengan operasional nyata Anda sebelum deploy produksi:

| Field | Default Saat Ini | Tindakan Sebelum Launch |
| :--- | :--- | :--- |
| `CANONICAL_ORIGIN` | `https://mendtrack.vercel.app` | Ubah jika suatu saat bermigrasi ke custom domain (perbarui juga `sitemap.xml`, `robots.txt`, dan tag `canonical`/`og:url`/`og:image` di `index.html`, `terms.html`, `privacy.html`, `contact.html`). |
| `OPERATOR_NAME` | `MendTrack` | Isi nama pengelola/badan usaha resmi jika berbeda (muncul otomatis di `/terms` dan `/privacy`). |
| `SUPPORT_EMAIL` | `support@brkhdenim.com` | Pastikan mailbox atau email forwarding Hostinger untuk alamat ini benar-benar aktif menerima email masuk (subdomain `mail.brkhdenim.com` di Stage 6 hanya untuk pengiriman keluar), atau ganti ke inbox aktif lain sebelum pengajuan Google OAuth. |
| `SUPPORT_WHATSAPP` | `""` (tersembunyi) | Opsional: isi nomor format `628...` bila ingin menampilkan kartu tombol WhatsApp di `/contact`. Jika dikosongkan, kartu WhatsApp otomatis disembunyikan agar tidak ada tautan kosong. |

---

## 2. Verifikasi Rute Publik & SEO Setelah Deploy Vercel

Setelah push ke Vercel, uji seluruh URL berikut di browser incognito (HTTP `200`, Light + Dark mode, `ID` + `EN`):

- `https://mendtrack.vercel.app/` (Hero, logo resmi, lookup `/t/:slug`, preview 4 alur kerja, harga flat MendTrack Pro `$9/bln` & `$90/thn`, FAQ, footer).
- `https://mendtrack.vercel.app/terms` (Syarat & Ketentuan sinkron Stage 7).
- `https://mendtrack.vercel.app/privacy` (Kebijakan Privasi termasuk pengungkapan *Google OAuth 2.0 Limited Use* dan hapus data 14 hari kerja).
- `https://mendtrack.vercel.app/contact` (Email resmi, tombol salin email, dan WhatsApp opsional).
- `https://mendtrack.vercel.app/admin?mode=register` (Tab **Daftar Workshop** langsung terbuka otomatis + tautan `/terms` dan `/privacy` di bawah kartu autentikasi).
- `https://mendtrack.vercel.app/robots.txt` (Memblokir `/admin`, `/hq`, `/track` dan menunjuk ke `sitemap.xml`).
- `https://mendtrack.vercel.app/sitemap.xml` (Valid XML berisi `/`, `/terms`, `/privacy`, `/contact`).

---

## 3. Pengaturan Google Cloud Console (OAuth Consent Screen)

1. Buka **Google Cloud Console** -> **APIs & Services** -> **OAuth consent screen** (atau **Google Auth Platform -> Branding**).
2. Isi bidang wajib berikut menggunakan domain yang sama:
   - **App name:** `MendTrack`
   - **User support email:** email aktif yang sama dengan `SITE_CONFIG.SUPPORT_EMAIL`
   - **App logo:** unggah `/icons/02-app-icon.png` (atau `icon-192.png` / `app-icon-512.png`, bentuk persegi 1:1)
   - **Application home page:** `https://mendtrack.vercel.app/`
   - **Application privacy policy link:** `https://mendtrack.vercel.app/privacy`
   - **Application terms of service link:** `https://mendtrack.vercel.app/terms`
   - **Authorized domains:** tambahkan domain produksi Anda (serta `supabase.co` untuk callback Supabase Auth `https://ncobbhceczfpxosgszwz.supabase.co/auth/v1/callback`).
3. Pada bagian **Data Access / Scopes**, pastikan hanya menggunakan non-sensitive basic identity scopes:
   - `openid`
   - `.../auth/userinfo.email`
   - `.../auth/userinfo.profile`
4. Verifikasi **Supabase Dashboard (`mendtrack_dev`) -> Authentication -> URL Configuration**:
   - **Site URL:** `https://mendtrack.vercel.app`
   - **Redirect URLs:** `https://mendtrack.vercel.app/admin` dan `https://mendtrack.vercel.app/admin/**`.
5. Ubah status **Publishing status** dari *Testing* ke **In production** (untuk non-sensitive scopes `email` & `profile`, Google biasanya hanya memeriksa kepemilikan domain/branding tanpa tinjauan scope sensitif yang panjang).

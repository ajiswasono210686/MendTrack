# Panduan Setup Stage 7: Langganan Gumroad & Super Admin (`/hq`)

Dokumen ini menjelaskan konfigurasi operasional untuk mengaktifkan langganan flat **MendTrack Pro (`$9/bln` atau `$90/thn`)** via **Gumroad** serta akses console founder **`/hq`** pada project Supabase **`mendtrack_dev` (`ncobbhceczfpxosgszwz`)**.

> **PENTING:** Jangan pernah menaruh API key, webhook token, atau `service_role` key langsung di kode repository. Seluruh rahasia hanya disimpan di **Supabase Edge Function Secrets**.

---

## 1. Jalankan Migrasi Database di `mendtrack_dev`

1. Buka **Supabase Dashboard -> SQL Editor** untuk project **`mendtrack_dev` (`ncobbhceczfpxosgszwz`)** (jangan jalankan di project legacy `mendtrack`).
2. Jalankan isi file `supabase/migrations/20261203000000_stage_7_billing_quotas_and_super_admin.sql` satu kali.
3. Migrasi bersifat 100% aditif (nol `DROP`/`DELETE`) dan otomatis:
   - Membuat paket flat `pro` (`MendTrack Pro`, `$9/bln` atau `$90/thn`, order unlimited, 10 anggota tim, 5 GB storage foto).
   - Memberikan trial penuh 14 hari untuk workshop yang sudah ada di `mendtrack_dev`.

---

## 2. Daftarkan Akun Founder di `public.platform_admins`

Halaman `/hq` hanya dapat diakses oleh user yang terdaftar aktif di `public.platform_admins` (tidak bisa didaftarkan dari klien).

Jalankan query berikut di **SQL Editor (`mendtrack_dev`)** dengan mengganti `<FOUNDER_EMAIL>` sesuai email login Supabase Anda:

```sql
INSERT INTO public.platform_admins (user_id, email, display_name, is_active)
SELECT
  u.id,
  lower(btrim(u.email)),
  COALESCE(NULLIF(btrim(u.raw_user_meta_data->>'full_name'), ''), split_part(u.email, '@', 1)),
  true
FROM auth.users u
WHERE lower(btrim(u.email)) = lower(btrim('<FOUNDER_EMAIL>'))
ON CONFLICT (user_id) DO UPDATE
SET is_active = true,
    email = EXCLUDED.email;
```

Setelah query sukses, buka `https://<domain-anda>/hq` dan masuk menggunakan akun founder tersebut (Email atau Google SSO).

---

## 3. Setup Produk Membership di Gumroad

1. Masuk ke [Gumroad](https://gumroad.com/) -> **Products -> New product** -> pilih tipe **Membership**.
2. Beri nama produk: **MendTrack Pro**.
3. Buat 2 opsi pembayaran (atau 2 tier/recurrence):
   - **Monthly:** `$9` / month
   - **Yearly:** `$90` / year (hemat 2 bulan)
4. Di tab **Content** produk Gumroad, aktifkan **Generate a unique license key per sale** (agar pelanggan juga bisa langsung copy-paste License Key ke menu **Langganan / Billing** di `/admin`).
5. Catat nilai berikut dari dashboard Gumroad:
   - **Product ID** (dari tab *Settings / License API* atau respons API produk Gumroad) -> simpan sebagai `GUMROAD_PRODUCT_ID`.
   - **Seller ID** (dari *Settings -> Advanced -> Ping* / payload test ping) -> simpan sebagai `GUMROAD_SELLER_ID`.
   - **Checkout URL Monthly** (mis. `https://<username>.gumroad.com/l/mendtrack-pro?recurrence=monthly`) -> simpan sebagai `GUMROAD_CHECKOUT_URL_MONTHLY`.
   - **Checkout URL Yearly** (mis. `https://<username>.gumroad.com/l/mendtrack-pro?recurrence=yearly`) -> simpan sebagai `GUMROAD_CHECKOUT_URL_YEARLY`.
6. Buat token acak panjang (mis. 32+ karakter hex) untuk keamanan webhook (`GUMROAD_WEBHOOK_TOKEN`), lalu di **Gumroad -> Settings -> Advanced -> Ping**, masukkan URL webhook:
   ```text
   https://ncobbhceczfpxosgszwz.supabase.co/functions/v1/billing-webhook-gumroad?token=<GUMROAD_WEBHOOK_TOKEN>
   ```

---

## 4. Konfigurasi Supabase Edge Function Secrets (`mendtrack_dev`)

Buka **Supabase Dashboard -> Project Settings -> Edge Functions -> Secrets** (atau via CLI `supabase secrets set --project-ref ncobbhceczfpxosgszwz`) dan tambahkan:

| Nama Secret | Wajib? | Fungsi |
| :--- | :--- | :--- |
| `GUMROAD_PRODUCT_ID` | Ya (untuk License Key) | Product ID produk **MendTrack Pro** di Gumroad untuk verifikasi `POST /v2/licenses/verify`. |
| `GUMROAD_SELLER_ID` | Ya (untuk Ping webhook) | Memverifikasi bahwa webhook benar berasal dari toko Gumroad Anda. |
| `GUMROAD_WEBHOOK_TOKEN` | Ya (untuk Ping webhook) | Shared secret di query `?token=...` atau header `x-webhook-token` pada `billing-webhook-gumroad`. |
| `GUMROAD_CHECKOUT_URL_MONTHLY` | Opsional (fallback manual jika kosong) | URL checkout bulanan Gumroad (`$9/bln`). |
| `GUMROAD_CHECKOUT_URL_YEARLY` | Opsional (fallback manual jika kosong) | URL checkout tahunan Gumroad (`$90/thn`). |
| `BILLING_MANUAL_WHATSAPP` | Opsional | Nomor WhatsApp founder (format `628...`) untuk bengkel Indonesia yang ingin bayar via transfer bank / QRIS manual dan diaktifkan lewat `/hq`. |
| `APP_BASE_URL` | Sudah ada (Stage 6) | URL produksi/staging Vercel MendTrack (mis. `https://mendtrack.vercel.app`). |

> Jika `GUMROAD_CHECKOUT_URL_MONTHLY` / `GUMROAD_CHECKOUT_URL_YEARLY` belum diisi, tombol upgrade di `/admin` tidak akan error melainkan menampilkan instruksi pembayaran manual / WhatsApp secara rapi.

---

## 5. Aktivasi Manual untuk Bengkel Lokal (Transfer Bank / QRIS)

1. Pemilik bengkel menghubungi Anda via WhatsApp dan melakukan transfer sesuai harga bulanan/tahunan.
2. Masuk ke **`/hq`** -> tab **Direktori Workshop** -> cari workshop berdasarkan nama/slug.
3. Klik **Override Paket / Trial**:
   - Pilih **Aktifkan Pro Manual**, pilih durasi (`30` hari bulanan atau `365` hari tahunan), centang **Catat invoice manual**, isi nominal `IDR` (mis. `145000` atau `1450000`), dan tulis catatan alasan.
4. Simpan -> akses workshop langsung aktif **`Pro`**, staff yang sempat dijeda otomatis pulih, dan invoice tercatat di riwayat billing Owner serta metrik MRR `IDR` di `/hq` beserta entri audit di `platform_audit_logs`.

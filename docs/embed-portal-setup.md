# Panduan Pemasangan Portal Embed After-Sales (B2B2C)

Dokumen ini menjelaskan cara mengaktifkan dan memasang **Portal After-Sales Embed MendTrack** (`/embed/<slug>`) pada website toko online brand raw denim mitra (Shopify, WordPress, maupun halaman HTML statis).

## 1. Aktivasi di Dashboard Admin MendTrack (Khusus Owner)

1. Masuk ke `/admin` menggunakan akun **Pemilik (Owner)** workshop.
2. Buka menu **Pengaturan Toko**, lalu pilih tab **Portal Embed B2B2C**.
3. Centang **Aktifkan Portal Embed di `/embed/<slug>`**.
4. Tambahkan minimal 1 domain toko brand mitra pada kolom **Daftar domain partner yang diizinkan (CSP `frame-ancestors`)**, satu origin per baris:
   - Domain utama produksi: `https://tokobrand.com`
   - Subdomain toko: `https://www.tokobrand.com`
   - Wildcard staging Shopify: `https://*.myshopify.com`
   - Uji coba lokal: `http://localhost:3000` atau `http://127.0.0.1:8080`
5. Pilih tampilan default (**Mode widget**, **Tema**, dan **Bahasa**) lalu klik **Simpan Pengaturan**.

> **Keamanan Fail-Closed:** Secara default, jika daftar domain partner kosong dan opsi uji coba *Izinkan semua domain HTTPS* dimatikan, server Vercel hanya mengirim `Content-Security-Policy: frame-ancestors 'self'`. Situs luar diblokir otomatis oleh browser, sementara pratinjau same-origin di modal Pengaturan Toko tetap berfungsi.

## 2. Parameter URL Opsional

Generator snippet di Pengaturan Toko otomatis menyusun parameter berikut sesuai pilihan Anda:

| Parameter | Nilai yang Didukung | Fungsi |
| :--- | :--- | :--- |
| `mode` | `both`, `intake`, `track` | Menentukan tampilan tab keduanya, khusus formulir klaim/estimasi, atau khusus lacak status |
| `theme` | `auto`, `light`, `dark` | Mengikuti preferensi perangkat atau mengunci tema terang/gelap Craft Ledger |
| `lang` | `id`, `en` | Bahasa awal tampilan widget (pengunjung tetap dapat beralih lewat tombol `ID / EN`) |
| `brand` | Teks hingga 100 karakter | Mengisi otomatis kolom **Nama brand / toko asal** pada formulir klaim |
| `claim` | `warranty` | Langsung memilih opsi **Klaim Garansi Brand** dan menampilkan kolom nomor order/invoice |

## 3. Contoh Pemasangan di Situs Brand Mitra

### A. Shopify (Online Store 2.0: Custom Liquid / Halaman Baru)
1. Di Admin Shopify, buka **Online Store > Pages > Add page** (misalnya judul *Repair & Warranty*) atau buka Theme Editor lalu tambahkan section **Custom Liquid**.
2. Tempelkan kode `<iframe>` hasil salin dari Pengaturan Toko MendTrack:

```html
<iframe
  id="mendtrack-embed-brkh-denim"
  src="https://mendtrack.vercel.app/embed/brkh-denim?mode=intake&brand=Sage+Denim&claim=warranty"
  title="BRKH DENIM After-Sales Portal"
  width="100%"
  height="780"
  loading="lazy"
  style="width:100%;border:0;border-radius:12px;overflow:hidden;"
></iframe>
```

### B. WordPress (Block Editor / Elementor)
1. Buat halaman baru (*Reparasi & Garansi*), tambahkan blok **Custom HTML** (atau widget HTML di Elementor).
2. Tempelkan kode `<iframe>` di atas lalu klik **Publish / Update**.

### C. Skrip Auto-Resize Opsional (Mencegah Scrollbar Ganda)
Widget MendTrack mengirim pesan `postMessage` (`mendtrack:embed:resize`) setiap kali tinggi formulir berubah (misalnya saat pelanggan mengunggah foto atau membuka detail tiket). Untuk menyesuaikan tinggi `<iframe>` secara otomatis di Shopify, WordPress, atau HTML statis, tempelkan skrip pendamping berikut tepat di bawah tag `<iframe>`:

```html
<script>
(function () {
  var frame = document.getElementById('mendtrack-embed-brkh-denim');
  window.addEventListener('message', function (event) {
    if (event.origin !== 'https://mendtrack.vercel.app') return;
    var data = event.data;
    if (!data || data.type !== 'mendtrack:embed:resize' || !frame) return;
    var h = Math.max(480, Math.min(3000, Number(data.height) || 780));
    frame.style.height = h + 'px';
  });
})();
</script>
```

## 4. Pemecahan Masalah Umum

- **Browser menampilkan "Refused to frame ... because an ancestor violates Content Security Policy":**
  - Pastikan domain persis tempat iframe ditempelkan (termasuk `www.` jika ada) sudah terdaftar pada **Daftar domain partner** di Pengaturan Toko, dan perubahan sudah disimpan.
  - Periksa bahwa **Aktifkan Portal Embed** dalam kondisi menyala.
- **Tampil pesan "Formulir klaim sedang tidak tersedia":**
  - Langganan **MendTrack Pro** atau masa Trial workshop sedang berakhir (Zero-Lockout Read-Only Mode). Pelacakan order aktif tetap berjalan, dan formulir klaim akan aktif kembali otomatis begitu Owner memperpanjang langganan.
- **Rute non-embed (`/admin`, `/hq`, `/t/<slug>`, `/`) gagal dimuat di iframe:**
  - Ini disengaja demi keamanan anti-clickjacking. Seluruh rute non-embed dan file `/embed.html` langsung tetap dikunci dengan `X-Frame-Options: DENY` dan `Content-Security-Policy: frame-ancestors 'none'`.

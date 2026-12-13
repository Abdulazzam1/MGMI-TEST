# MGMI Omnichannel Core

Prototipe fondasi sistem untuk produk functional nutrition omnichannel: melacak setiap unit dari pabrik sampai konsumen, menjaga stok tidak terjual ganda, dan membuat kasir toko tetap bekerja tanpa internet.

Dibuat untuk technical assignment Product Engineer, Consumer Goods.

| Dokumen | Isi |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Diagram, skema database, strategi konkurensi, alasan teknologi |
| [PRODUCT_DEFENSE.md](PRODUCT_DEFENSE.md) | Empat kasus operasional: solusi, trade-off, metrik bisnis |
| [db/schema.sql](db/schema.sql) | Skema lengkap dengan komentar |

## Menjalankan

Butuh Node.js 22.9 atau lebih baru. **Docker tidak wajib**: tanpa konfigurasi, aplikasi menyalakan server PostgreSQL 17 asli dari paket npm, dengan data sementara.

```bash
npm install
npm test        # 58 tes, sekitar setengah menit
npm run demo    # menjalankan ketiga alur inti dan mencetak hasilnya
npm run dev     # API di http://localhost:3000, sudah berisi data contoh
```

Dengan DATABASE_URL, jalankan demo di database kosong yang terpisah, karena demo mengisi data master dan tidak bisa diulang di database yang sudah berisi data.

Dengan Docker, data tersimpan permanen:

```bash
docker compose up --build
```

<details>
<summary>Bila PostgreSQL bawaan tidak bisa berjalan di mesin Anda</summary>

PostgreSQL menolak dijalankan sebagai root, misalnya di dalam container. Arahkan ke database mana pun sebagai gantinya:

```bash
docker compose up -d db
docker compose exec db createdb -U mgmi mgmi_test
TEST_DATABASE_URL=postgres://mgmi:mgmi@localhost:5433/mgmi_test npm test
DATABASE_URL=postgres://mgmi:mgmi@localhost:5433/mgmi npm run dev
```

`TEST_DATABASE_URL` harus database khusus tes, karena isinya dikosongkan sebelum setiap tes.
</details>

## Mencoba tiga alur inti

Saat `npm run dev` mulai, terminal mencetak label contoh (QR dan kode gosok) untuk setiap lokasi.

**1. Verifikasi hologram.** Ganti `qr` dan `pin` dengan label `@ IDM-SMG` dari terminal:

```bash
curl -X POST localhost:3000/api/verify -H 'Content-Type: application/json' \
  -d '{"qr":"MGN-….…","deviceId":"hp-1","lat":-6.97,"lng":110.42}'

# Serial yang sama dari Medan beberapa detik kemudian → SUSPICIOUS, IMPOSSIBLE_TRAVEL
curl -X POST localhost:3000/api/verify -H 'Content-Type: application/json' \
  -d '{"qr":"MGN-….…","deviceId":"hp-2","lat":3.6,"lng":98.67}'

# Pemilik membuktikan diri dengan kode gosok → tercatat terjual, lalu verified
curl -X POST localhost:3000/api/verify -H 'Content-Type: application/json' \
  -d '{"qr":"MGN-….…","pin":"123456","deviceId":"hp-1"}'
```

**2. Order dan stok**

```bash
curl -X POST localhost:3000/api/orders -H 'Content-Type: application/json' -H 'Idempotency-Key: order-1' \
  -d '{"channel":"D2C","customerRef":"budi","lines":[{"sku":"FN-OAT-500","qty":2}]}'

curl -X POST localhost:3000/api/orders/<id>/pay -H 'Content-Type: application/json' \
  -d '{"providerRef":"QRIS-001","amountIdr":570000,"method":"QRIS"}'
curl -X POST localhost:3000/api/orders/<id>/fulfill
curl localhost:3000/api/stock/FN-OAT-500
```

**3. Sync POS offline.** Kirim permintaan yang sama dua kali; yang kedua dijawab `duplicate`:

```bash
curl -X POST localhost:3000/api/pos/sync -H 'Content-Type: application/json' -d '{
  "store": "STR-BDG", "deviceId": "tablet-1",
  "transactions": [{
    "clientTxnId": "3f0c9a52-6a51-4b7e-9d0e-0d5a7c1b2e11",
    "occurredAt": "2026-12-13T10:00:00+07:00",
    "cashierRef": "kasir-1",
    "payment": { "method": "CASH" },
    "items": [{ "barcode": "8990000000017", "serial": "<kode @ STR-BDG>", "unitPriceIdr": 285000 }]
  }]
}'
```

Toko dianggap offline setelah 5 menit tanpa detak, lalu stoknya ditutup dari kanal online. Untuk membukanya lagi: `POST /api/pos/heartbeat` dengan `{"store":"STR-BDG","pendingTransactions":0}`.

<details>
<summary>Daftar lengkap endpoint</summary>

| Pilar | Endpoint | Guna |
|---|---|---|
| A | `POST /api/production/batches` | Membuat batch beserta pallet, karton, unit, dan data label |
| A | `POST /api/warehouse/receipts` | Pallet diterima di gudang pusat |
| A | `POST /api/shipments` | Kirim pallet/karton ke hub, toko, atau distributor |
| A | `POST /api/quarantine` | Tahan atau lepas unit bermasalah |
| A | `GET /api/serials/:code/trace` | Silsilah dan riwayat satu unit |
| A | `POST /api/verify` | Scan konsumen |
| B | `POST /api/orders` | Buat order dan tahan stok (wajib `Idempotency-Key`) |
| B | `POST /api/orders/:id/pay` · `allocate` · `fulfill` · `cancel` | Siklus hidup order |
| B | `GET /api/orders/:id` · `GET /api/stock/:sku` | Detail order, ATP per lokasi |
| C | `POST /api/pos/sync` | Menerima antrean transaksi offline |
| C | `POST /api/pos/heartbeat` · `validate-unit` | Detak toko, pemeriksaan barcode + hologram |
| C | `GET /api/pos/:store/snapshot` | Daftar unit untuk validasi tanpa internet |
| D | `GET /api/command-center/stock` | Stok semua titik, Days of Inventory, peringatan |
| D | `GET /api/command-center/diversion` | Radar kebocoran wilayah distributor |
| D | `GET /api/command-center/anomalies` · `cases` · `stock-drift` | Tiket fraud, tiket rekonsiliasi, audit stok |
</details>

## Ringkasan keputusan

1. **Satu aplikasi, satu PostgreSQL.** Order, stok, dan serial berubah dalam satu transaksi.
2. **Stok ditahan saat order dibuat, bukan saat dibayar**, dengan batas 15 menit. Tidak ada dua orang yang sama-sama membayar unit terakhir.
3. **Row lock pesimistik untuk stok**, dengan `CHECK` database sebagai jaring terakhir.
4. **Penjualan offline adalah fakta, bukan permintaan.** Server tidak menolaknya; server mengalihkan order online yang terdampak.
5. **QR membuktikan keaslian, kode gosok membuktikan kepemilikan.** Dengan begitu scan di rak tidak menghasilkan poin.
6. **Uang tidak pernah hilang dari catatan.** Pembayaran ganda atau terlambat dicatat lalu ditandai untuk refund.

## Tes

| Skenario wajib | Contoh yang diuji |
|---|---|
| Race condition stok | 50 order serentak untuk 1 unit terakhir; 80 order untuk 30 unit di dua gudang; kasir lawan online untuk unit yang sama; bayar, batal, dan kedaluwarsa bersamaan |
| Transisi status hologram | Ke-20 pasangan status, di TypeScript dan di trigger database; 20 perangkat mengklaim satu kode gosok |
| Idempotensi sync offline | Antrean yang sama dikirim 15 kali bersamaan; struk diketik ulang dengan ID baru; ID sama dengan isi berbeda |

Tes berjalan di PostgreSQL sungguhan dengan 60 koneksi, bukan mock. Setelah setiap tes database, view `stock_drift` diperiksa: jumlah stok, serial fisik, ledger, dan reservasi harus cocok.

Tesnya sendiri juga diuji dengan merusak kode secara sengaja, misalnya menghapus row lock, mematikan trigger, atau mengabaikan referensi pembayaran. Kedua belas kerusakan yang dicoba membuat tes gagal. Cara ini menemukan satu tes race yang semula selalu hijau karena koneksinya belum hangat, dan tes itu sudah diperbaiki.

## Batasan

- **Belum ada autentikasi dan otorisasi.** Semua endpoint terbuka. Ini syarat pertama sebelum dipakai di luar lokal.
- **Belum ada antarmuka.** Portal konsumen, aplikasi kasir, dan dasbor masih berupa API. Kasir offline ada dalam versi mini di [`scripts/demo.ts`](scripts/demo.ts).
- **Belum ada alur retur.** Barang kembali perlu lewat karantina dan pemeriksaan sebelum dijual lagi.
- **Barang dalam perjalanan belum dimodelkan.** Pengiriman langsung menambah stok tujuan.
- **Belum ada uji beban.** Kebenaran di bawah konkurensi sudah diuji, kapasitasnya belum.
- **Satu kunci rahasia untuk semua hologram.** Produksi butuh kunci per batch yang bisa dirotasi.
- **Wilayah scan ditentukan dari pusat kota terdekat**, bukan batas administratif.
- **Poin loyalti dan atribusi iklan** baru berupa rancangan di [PRODUCT_DEFENSE.md](PRODUCT_DEFENSE.md).

## Yang akan dikembangkan berikutnya

1. Autentikasi per peran (kasir, gudang, distributor, admin) dan pembatasan laju pada `/api/verify`.
2. Aplikasi kasir PWA dengan antrean di IndexedDB dan cadangan ke perangkat kedua di toko.
3. Penerimaan barang di tujuan, stok dalam perjalanan, dan retur.
4. Uji beban flash sale pada satu SKU, lalu pengoptimalan sesuai hasilnya.
5. Rebate distributor berbasis scan (Kasus 1), kemudian poin loyalti (Kasus 2).

## Penggunaan AI

Prototipe dan dokumen ini dikerjakan dengan bantuan AI coding assistant (Claude), sesuai panduan assessment.

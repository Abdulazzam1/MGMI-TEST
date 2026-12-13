# MGMI Omnichannel Core

Prototipe fondasi sistem untuk produk functional nutrition omnichannel: melacak setiap unit dari pabrik sampai konsumen, menjaga stok tidak terjual ganda, dan membuat kasir toko tetap bekerja tanpa internet.

Dibuat untuk technical assignment Product Engineer, Consumer Goods.

| Dokumen | Isi |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Diagram, skema database, strategi konkurensi, alasan teknologi |
| [PRODUCT_DEFENSE.md](PRODUCT_DEFENSE.md) | Empat kasus operasional: solusi, trade-off, metrik bisnis |
| [docs/LOAD_TEST.md](docs/LOAD_TEST.md) | Hasil uji beban flash sale satu SKU |
| [db/schema.sql](db/schema.sql) | Skema lengkap dengan komentar |

## Yang sudah dibangun

| Bagian | Isi |
|---|---|
| Serialisasi | Pallet, karton, dan unit dengan QR bertanda tangan; riwayat lengkap per unit |
| Verifikasi hologram | Cek keaslian, kode gosok sekali pakai, radar kloning dan kebocoran wilayah |
| Order dan stok | Alokasi tanpa overselling, batas waktu bayar, pengambilan FEFO, pembatalan |
| POS offline | Sync idempoten, rekonsiliasi bila unit yang sama juga terjual online |
| Retur | Per serial: stok, refund, dan poin berubah dalam satu transaksi |
| Poin loyalti | Poin hanya dari kode gosok, masa tunggu untuk kanal tanpa data penjualan, penukaran |
| Atribusi iklan | Voucher dari klik iklan, tingkat scan, lift antarrayon, iROAS |
| Akses | API key per peran, perangkat kasir terikat ke tokonya, pembatas laju untuk endpoint publik |
| Command center | Stok semua titik, Days of Inventory, diversi, tiket fraud dan rekonsiliasi |

## Menjalankan

Butuh Node.js 22.9 atau lebih baru. **Docker tidak wajib**: tanpa konfigurasi, aplikasi menyalakan server PostgreSQL 17 asli dari paket npm, dengan data sementara.

```bash
npm install
npm test            # 106 tes, kurang dari satu menit
npm run demo        # menjalankan tiga alur inti, poin, voucher, dan retur, lalu mencetak hasilnya
npm run dev         # API di http://localhost:3000, sudah berisi data contoh
npm run load-test   # flash sale 2.000 order ke satu SKU, beberapa detik
```

Dengan DATABASE_URL, jalankan demo di database kosong yang terpisah, karena demo mengisi data master dan tidak bisa diulang di database yang sudah berisi data.

Dengan Docker, data tersimpan permanen:

```bash
docker compose up --build
```

Skema dipasang saat database masih kosong dan belum ada migrasi. Bila Anda pernah menjalankan versi sebelumnya, hapus dulu volumenya dengan `docker compose down -v`. Perintah itu menghapus seluruh datanya.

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

## API key

Semua endpoint selain verifikasi, klaim poin, penukaran voucher, dan `/healthz` butuh API key. Saat pertama dijalankan, `npm run dev` mencetak satu key contoh per peran. Simpan dua di antaranya untuk contoh di bawah:

```bash
ADMIN=mgmi_…    # boleh semua
KASIR=mgmi_…    # STORE_DEVICE, hanya untuk toko STR-BDG
```

| Keadaan | Jawaban |
|---|---|
| Tanpa key, key salah, atau key sudah dicabut | `401 UNAUTHENTICATED` |
| Key benar, perannya tidak berhak | `403 FORBIDDEN` |
| Perangkat kasir mengirim data toko lain | `403 WRONG_STORE` |
| Endpoint publik dipanggil terlalu sering | `429 RATE_LIMITED` |

Di database sendiri, key dibuat lewat perintah dan hanya ditampilkan sekali. Database hanya menyimpan hash-nya:

```bash
DATABASE_URL=postgres://… npm run create-key -- --role STORE_DEVICE --store STR-BDG --name tablet-kasir-1
```

Peran yang tersedia: `WAREHOUSE`, `STORE_DEVICE`, `CS`, `MARKETING`, `ADMIN`.

## Mencoba alurnya

Saat `npm run dev` mulai, terminal juga mencetak label contoh (QR dan kode gosok) untuk setiap lokasi.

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
curl -X POST localhost:3000/api/orders -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: order-1' \
  -d '{"channel":"D2C","customerRef":"budi","lines":[{"sku":"FN-OAT-500","qty":2}]}'

curl -X POST localhost:3000/api/orders/<id>/pay -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' \
  -d '{"providerRef":"QRIS-001","amountIdr":570000,"method":"QRIS"}'
curl -X POST localhost:3000/api/orders/<id>/fulfill -H "Authorization: Bearer $ADMIN"
curl localhost:3000/api/stock/FN-OAT-500 -H "Authorization: Bearer $ADMIN"
```

**3. Sync POS offline.** Kirim permintaan yang sama dua kali; yang kedua dijawab `duplicate`:

```bash
curl -X POST localhost:3000/api/pos/sync -H "Authorization: Bearer $KASIR" \
  -H 'Content-Type: application/json' -d '{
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

**4. Poin, lalu retur.** Memakai unit yang baru terjual di langkah 3:

```bash
# Pembeli menggosok kodenya → poin langsung aktif, karena penjualannya tercatat di kasir
curl -X POST localhost:3000/api/loyalty/claim -H 'Content-Type: application/json' \
  -d '{"qr":"<qr @ STR-BDG>","pin":"<kode gosok>","phone":"081234567890","deviceId":"hp-1"}'

# Barang dikembalikan → refund tercatat, poin dibalik, unit masuk karantina karena segelnya sudah dibuka
curl -X POST localhost:3000/api/returns -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: retur-1' \
  -d '{"serial":"<kode @ STR-BDG>","location":"STR-BDG","condition":"OPENED","reason":"tidak cocok"}'
```

<details>
<summary>Daftar lengkap endpoint</summary>

`ADMIN` boleh memakai semuanya. Kolom terakhir menyebut peran lain yang juga boleh.

| Pilar | Endpoint | Guna | Peran |
|---|---|---|---|
| A | `POST /api/production/batches` | Membuat batch beserta pallet, karton, unit, dan data label | – |
| A | `POST /api/warehouse/receipts` | Pallet diterima di gudang pusat | `WAREHOUSE` |
| A | `POST /api/shipments` | Kirim pallet/karton ke hub, toko, atau distributor | `WAREHOUSE` |
| A | `POST /api/quarantine` | Tahan atau lepas unit bermasalah | `WAREHOUSE` |
| A | `GET /api/serials/:code/trace` | Silsilah dan riwayat satu unit | `WAREHOUSE`, `CS` |
| A | `POST /api/verify` | Scan konsumen | publik |
| B | `POST /api/orders` | Buat order dan tahan stok (wajib `Idempotency-Key`) | `CS` |
| B | `POST /api/orders/:id/pay` | Catat pembayaran dari payment gateway | – |
| B | `POST /api/orders/:id/allocate` · `fulfill` | Sahkan reservasi, ambil unit, dan kirim | `WAREHOUSE` |
| B | `POST /api/orders/:id/cancel` | Batalkan order | `CS` |
| B | `GET /api/orders/:id` · `GET /api/stock/:sku` | Detail order, ATP per lokasi | `WAREHOUSE`, `CS` |
| B | `POST /api/returns` | Retur per serial (wajib `Idempotency-Key`) | `WAREHOUSE`, `CS` |
| C | `POST /api/pos/sync` | Menerima antrean transaksi offline | `STORE_DEVICE` |
| C | `POST /api/pos/heartbeat` · `validate-unit` | Detak toko, pemeriksaan barcode + hologram | `STORE_DEVICE` |
| C | `GET /api/pos/:store/snapshot` | Daftar unit untuk validasi tanpa internet | `STORE_DEVICE` |
| D | `GET /api/command-center/stock` | Stok semua titik, Days of Inventory, peringatan | `WAREHOUSE`, `CS` |
| D | `GET /api/command-center/diversion` · `stock-drift` | Radar kebocoran wilayah, audit stok | `WAREHOUSE` |
| D | `GET /api/command-center/anomalies` · `cases` | Tiket fraud, tiket rekonsiliasi | `WAREHOUSE`, `CS` |
| Loyalti | `POST /api/loyalty/claim` | Klaim poin dengan kode gosok | publik |
| Loyalti | `POST /api/loyalty/redeem` · `GET /api/loyalty/accounts/:id` | Tukar poin (wajib `Idempotency-Key`), saldo dan riwayat | `CS` |
| Loyalti | `POST /api/loyalty/claims/:id/review` | Putuskan klaim yang tertahan | `CS` |
| Loyalti | `POST /api/loyalty/activate-pending` | Aktifkan poin yang jatuh tempo; juga berjalan otomatis | – |
| Iklan | `POST /api/marketing/touchpoints` · `vouchers` | Catat klik iklan, terbitkan voucher | `MARKETING` |
| Iklan | `POST /api/marketing/vouchers/redeem` | Tukar voucher dengan scan kemasan | publik |
| Iklan | `GET /api/marketing/attribution?campaign=&from=&to=` | Laporan voucher, tingkat scan, lift, dan iROAS | `MARKETING` |
</details>

## Ringkasan keputusan

1. **Satu aplikasi, satu PostgreSQL.** Order, stok, dan serial berubah dalam satu transaksi.
2. **Stok ditahan saat order dibuat, bukan saat dibayar**, dengan batas 15 menit. Tidak ada dua orang yang sama-sama membayar unit terakhir.
3. **Row lock pesimistik untuk stok**, dengan `CHECK` database sebagai jaring terakhir.
4. **Penjualan offline adalah fakta, bukan permintaan.** Server tidak menolaknya; server mengalihkan order online yang terdampak.
5. **QR membuktikan keaslian, kode gosok membuktikan kepemilikan.** Dengan begitu scan di rak tidak menghasilkan poin.
6. **Uang tidak pernah hilang dari catatan.** Pembayaran ganda atau terlambat dicatat lalu ditandai untuk refund.
7. **Sistem yang memutuskan unit retur layak dijual lagi**, bukan hanya petugas. Unit yang kode gosoknya sudah terpakai tidak pernah kembali ke rak.
8. **Endpoint tertutup kecuali dinyatakan publik.** Satu tes memeriksa seluruh daftar endpoint.

## Tes

| Skenario wajib | Contoh yang diuji |
|---|---|
| Race condition stok | 50 order serentak untuk 1 unit terakhir; 80 order untuk 30 unit di dua gudang; kasir lawan online untuk unit yang sama; bayar, batal, dan kedaluwarsa bersamaan |
| Transisi status hologram | Ke-30 pasangan status, di TypeScript dan di trigger database; 20 perangkat mengklaim satu kode gosok |
| Idempotensi sync offline | Antrean yang sama dikirim 15 kali bersamaan; struk diketik ulang dengan ID baru; ID sama dengan isi berbeda |

| Skenario tambahan | Contoh yang diuji |
|---|---|
| Retur | Dua petugas meretur unit yang sama bersamaan; unit terbuka tidak bisa dijual lagi; struk lama yang baru ter-sync setelah retur |
| Poin loyalti | 20 klaim bersamaan untuk satu kode gosok; penukaran bersamaan melebihi saldo; kasir menggosok kode sebelum barang terjual |
| Atribusi iklan | Satu voucher dipakai untuk 10 unit sekaligus; lift dan iROAS dibandingkan dengan hitungan tangan |
| Akses | Setiap endpoint menolak permintaan tanpa key; perangkat satu toko tidak bisa menyentuh toko lain |

Tes berjalan di PostgreSQL sungguhan dengan 60 koneksi, bukan mock. Setelah setiap tes database, view `stock_drift` diperiksa: jumlah stok, serial fisik, ledger, dan reservasi harus cocok.

Tesnya sendiri juga diuji dengan merusak kode secara sengaja, misalnya menghapus row lock, mematikan trigger, atau mengabaikan referensi pembayaran. Ke-46 kerusakan yang dicoba membuat tes gagal. Cara ini menemukan beberapa tes race yang semula selalu hijau, misalnya karena koneksinya belum hangat, dan tes itu sudah diperbaiki.

## Yang belum ada

- **Antarmuka.** Portal konsumen, aplikasi kasir, halaman promo, dan dasbor masih berupa API. Kasir offline ada dalam versi mini di [`scripts/demo.ts`](scripts/demo.ts).
- **Login pengguna.** Yang dikenali adalah klien (tablet, sistem gudang, tim), bukan orangnya. Pencabutan key masih lewat SQL (`api_keys.revoked_at`).
- **Pembatas laju lintas server.** Hitungannya disimpan di memori satu proses, jadi berlaku untuk satu instance API saja.
- **Migrasi skema.** Perubahan skema butuh database baru.
- **Barang dalam perjalanan.** Pengiriman langsung menambah stok tujuan.
- **Pengiriman uang.** Refund dan cashback hanya dicatat; mengirimnya tetap pekerjaan manusia atau payment gateway.
- **Kedaluwarsa poin dan katalog hadiah.** Nilai poin, masa tunggu, dan batas klaim masih usulan awal.
- **Impor data iklan dan pesanan DC.** Tabelnya ada, tetapi masih diisi lewat SQL.
- **Kunci hologram per batch.** Saat ini satu kunci rahasia untuk semua; produksi butuh rotasi.
- **Batas wilayah administratif.** Wilayah scan ditentukan dari pusat kota terdekat.

## Yang akan dikembangkan berikutnya

1. Aplikasi kasir PWA dengan antrean di IndexedDB dan cadangan ke perangkat kedua di toko.
2. Migrasi skema dan login per pengguna.
3. Optimasi SKU panas sesuai hasil [uji beban](docs/LOAD_TEST.md), dimulai dari penolakan tanpa mengunci saat stok habis.
4. Penerimaan barang di tujuan dan stok dalam perjalanan.
5. Rebate distributor berbasis scan (Kasus 1).

## Penggunaan AI

Prototipe dan dokumen ini dikerjakan dengan bantuan AI coding assistant (Claude), sesuai panduan assessment.

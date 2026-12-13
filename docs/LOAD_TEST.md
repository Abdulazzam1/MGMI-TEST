# Uji beban: flash sale satu SKU

**Hasil utama:** 2.000 order dengan 50 permintaan bersamaan untuk 500 unit menghasilkan tepat 500 order diterima dan 1.500 ditolak (409), dalam sekitar 2 detik. Di semua 18 pengukuran tidak ada overselling, tidak ada error, dan `stock_drift` kosong.

**Titik macetnya** adalah kunci baris stok SKU itu, sesuai rancangan. Bila semua order diterima, satu SKU sanggup sekitar **600 order/detik** di mesin ini. Beban yang sama di 20 SKU sekitar 1,8 kali lebih cepat.

Semua angka diukur dengan [`scripts/load-test.ts`](../scripts/load-test.ts) pada 13 Desember 2026, pukul 11.31–11.34 WIB.

## Cara mengukur

```bash
npm run load-test                                              # skenario A
npm run load-test -- --stock 2000                              # skenario B
npm run load-test -- --stock 2000 --skus 20                    # skenario C
npm run load-test -- --orders 5000 --concurrency 100 --pool 20 # semua parameter bisa diatur
```

| | |
|---|---|
| Mesin | Laptop, Intel Core i7-13620H (10 core, 16 thread), RAM 24 GB, SSD NVMe, Windows 11 |
| Perangkat lunak | Node.js 24.11.1, PostgreSQL 17.12 bawaan npm, `fsync=on` |
| Server | Satu proses Node, pool 20 koneksi (sama dengan nilai bawaan aplikasi) |
| Jalur | `POST /api/orders` lewat HTTP: autentikasi, validasi, `Idempotency-Key`, transaksi stok lengkap |
| Pemanasan | 300 order atau lebih ke SKU lain, tidak ikut dihitung |
| Pengulangan | Tiga kali per skenario, yang ditampilkan median |

Skrip memeriksa sendiri hasilnya dan keluar dengan kode 1 bila ada unit yang terjual berlebih.

## Hasil

| Skenario (2.000 order) | Order/detik (rentang) | p50 | p95 | p99 | Koneksi menunggu kunci | CPU server |
|---|---|---|---|---|---|---|
| **A.** 1 SKU, 500 unit, 50 bersamaan | 1.022 (1.004–1.176) | 35 ms | 116 ms | 182 ms | 13,8 dari 20 | 100% |
| **B.** 1 SKU, 2.000 unit, 50 bersamaan | 608 (555–632) | 70 ms | 135 ms | 210 ms | 17,8 dari 20 | 69% |
| **C.** 20 SKU, 2.000 unit, 50 bersamaan | 1.071 (1.014–1.154) | 42 ms | 59 ms | 213 ms | 0 dari 20 | 105% |
| **D.** Seperti A, 200 bersamaan | 1.111 (1.093–1.217) | 129 ms | 355 ms | 431 ms | 13,8 dari 20 | 90% |
| **E.** Seperti B, pool 50 koneksi | 524 (523–526) | 41 ms | 349 ms | 588 ms | 47,1 dari 50 | 74% |
| **F.** Seperti B, pool 5 koneksi | 669 (651–675) | 73 ms | 87 ms | 122 ms | 2,9 dari 5 | 74% |

CPU 100% berarti satu inti penuh. Di skenario A, order yang diterima butuh p50 75 ms, p95 178 ms, dan p99 237 ms; yang ditolak p50 33 ms, p95 42 ms, dan p99 72 ms.

| Hasil akhir | A | B | C | D | E | F |
|---|---|---|---|---|---|---|
| Diterima (201) | 500 | 2.000 | 2.000 | 500 | 2.000 | 2.000 |
| Ditolak (409) | 1.500 | 0 | 0 | 1.500 | 0 | 0 |
| Jawaban lain | 0 | 0 | 0 | 0 | 0 | 0 |
| Baris `stock_drift` | 0 | 0 | 0 | 0 | 0 | 0 |

## Cara membacanya

**Satu SKU dibatasi kunci, bukan CPU.** Di B, hampir semua koneksi (17,8 dari 20) sedang menunggu baris stok yang sama, sementara server baru memakai 69% dari satu inti. Laju 608 order/detik berarti tiap order memegang giliran sekitar 1,6 ms.

**Banyak SKU dibatasi proses Node.** Di C tidak ada yang menunggu kunci, dan prosesnya sudah memakai satu inti penuh. Menambah instance API membantu di sini, tetapi tidak membantu B.

**Menambah koneksi database justru merugikan SKU panas.** Pool 50 lebih lambat daripada pool 20, dan p99-nya 2,8 kali lebih buruk. Pool 5 sama cepatnya dengan p99 terbaik. Koneksi tambahan hanya memperpanjang antrean di dalam database.

**Penolakan pun ikut mengantre.** Setelah stok habis, setiap order masih mengunci baris stok sebelum ditolak.

## Langkah optimasi berikutnya

Urutannya mengikuti "Batas skala" di [ARCHITECTURE.md](../ARCHITECTURE.md), disesuaikan dengan hasil di atas:

1. **Tolak lebih awal.** Baca ATP tanpa kunci; bila nol, langsung jawab 409. Ini aman karena keputusan menerima tetap diambil di bawah kunci. Risikonya hanya penolakan yang sedikit terlalu cepat saat ada hold yang baru dilepas.
2. **Batasi jumlah order yang diproses bersamaan per SKU** di aplikasi. Skenario F menunjukkan p99 turun tanpa kehilangan throughput.
3. **Persingkat waktu memegang kunci** dengan menggabungkan beberapa perintah SQL di dalam transaksi menjadi satu.
4. **Pecah baris stok SKU panas** menjadi beberapa ember, atau pasang antrean per SKU untuk flash sale terjadwal. Ini baru diperlukan bila target penjualannya melebihi ratusan order per detik untuk satu SKU.

Belum satu pun dari langkah ini dikerjakan atau diukur.

## Batas pengukuran ini

- **Penembak, server, dan database berbagi satu laptop.** Angka absolutnya tidak bisa dibawa ke production. Yang bisa dipakai adalah perbandingan antarskenario.
- **Hasil bergeser antarwaktu.** Putaran percobaan beberapa menit sebelumnya 18–32% lebih cepat, tergantung skenario, dengan kesimpulan yang sama.
- **Tidak ada latensi jaringan.** Bila database berada di mesin lain, setiap perintah SQL menambah waktu memegang kunci, sehingga batas per SKU akan lebih rendah.
- **Durasinya pendek**, 2 sampai 4 detik per pengukuran. Perilaku jangka panjang seperti autovacuum dan pertumbuhan tabel belum teruji.
- Hanya pembuatan order yang diuji. Pembayaran, sync POS, dan scan belum.

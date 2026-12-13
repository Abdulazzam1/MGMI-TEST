# Product Defense: empat kasus operasional

Setiap kasus dijawab dengan pola yang sama: inti masalahnya, solusi, batas dan trade-off, metrik, lalu apa yang sudah ada di prototipe dan apa yang baru berupa rancangan.

> **Tentang angka.** Saya tidak punya data internal mGanik. Semua angka rupiah dan target di bawah adalah **ilustrasi atau usulan awal** yang harus diganti dengan baseline nyata. Rumusnya yang saya pertahankan, bukan angkanya.

## Ringkasan

| Kasus | Jawaban dalam satu kalimat | Metrik utama |
|---|---|---|
| 1. Gray market | Buktikan lewat **pola karton**, lalu hilangkan untungnya dengan membayar subsidi setelah produk terbukti sampai di wilayahnya | Rupiah subsidi yang bocor |
| 2. Fraud poin | Poin butuh **dua bukti**: produk terjual, dan kemasan sudah dibuka | Persentase poin yang diklaim tidak sah |
| 3. Iklan → Indomaret | Tukar voucher **di kemasan, bukan di kasir**, lalu ukur dampak sesungguhnya dengan eksperimen per rayon | Incremental ROAS |
| 4. Split-brain | Penjualan fisik menang, pelanggan online **dialihkan dulu, baru ditawari pilihan** | Persentase order tergeser yang selesai otomatis |

**Urutan pengerjaan yang saya usulkan: 4 → 1 → 2 → 3.** Kasus 4 melindungi transaksi harian. Kasus 1 memakai data yang sudah terkumpul dari distribusi. Kasus 2 menunggu perubahan kemasan. Kasus 3 bergantung pada tingkat scan yang baru tumbuh setelah program poin di Kasus 2 berjalan.

---

## Kasus 1: Kebocoran wilayah (gray-market diversion)

### Inti masalah

Distributor daerah membeli dengan harga subsidi, lalu menjualnya di marketplace kota besar. Ada dua pertanyaan berbeda: **siapa yang membocorkan** (soal pembuktian), dan **kenapa itu menguntungkan** (soal insentif). Sistem yang hanya menjawab pertanyaan pertama akan terus mengejar pelanggar baru.

### Solusi

**1. Setiap unit membawa silsilahnya.** Saat surat jalan dibuat, yang dipindai cukup label pallet atau karton, dan seluruh unit di dalamnya otomatis terikat ke distributor penerima:

```
unit MGN-… → karton (SSCC) → pallet (SSCC) → surat jalan SJ-… → Distributor Medan, wilayah MDN & PMS
```

Hubungan unit ke karton asal tidak pernah dihapus, walau kartonnya sudah dibuka. Maka satu unit dari mana pun bisa menunjuk surat jalan asalnya.

**2. Kekuatan bukti dibedakan.** Satu scan di Jakarta bukan bukti, karena bisa saja oleh-oleh. Yang membedakan adalah apakah unit dari karton yang sama muncul bersama-sama:

| Yang terlihat | Penjelasan paling mungkin | Tingkat | Tindakan |
|---|---|---|---|
| 1–2 unit tersebar di luar wilayah | Pembeli bepergian atau mengirim ke keluarga | Lemah | Pantau, jangan menuduh |
| ≥ 3 unit **dari karton yang sama** di satu kota asing | Stok dipindahkan dalam jumlah grosir | Kuat | Minta klarifikasi dengan nomor surat jalan |
| Pembelian uji dari toko marketplace yang dicurigai, lalu dipindai | Rantai penjual → karton → distributor terbukti | Sangat kuat | Proses sesuai kontrak |

Baris ketiga menjawab "tanpa inspeksi fisik manual". Tim cukup membeli satu unit dari penjual yang harganya di bawah harga dasar, memindainya, dan nama distributornya langsung muncul. Biayanya seharga satu produk.

**3. Cabut untungnya.** Subsidi tidak lagi dipotong di depan, melainkan dibayar sebagai **rebate setelah unit terbukti sampai ke konsumen di wilayahnya**:

```
rebate = subsidi per unit × unit terjual di dalam wilayah (terbukti lewat scan, disesuaikan tingkat scan wilayah itu)
```

Distributor yang membuang barang ke Jakarta membelinya dengan harga normal, sehingga selisih yang selama ini diperjualbelikan hilang. Kuota periode berikutnya mengikuti penjualan dalam wilayah, bukan jumlah pesanan.

### Batas dan trade-off

- **Hanya unit yang dipindai yang terlihat.** Tingkat scan di Jakarta kemungkinan lebih tinggi daripada di daerah, sehingga persentase kebocoran mentah terlihat terlalu besar. Pakailah untuk **membandingkan** antardistributor, bukan sebagai angka mutlak.
- **Pelaku bisa beradaptasi**, misalnya dengan mencampur isi karton supaya polanya pecah. Langkah berikutnya adalah pengelompokan per surat jalan. Pelaku juga bisa merusak hologram, tetapi produk tanpa hologram adalah tanda bahaya yang bisa dikomunikasikan ke konsumen.
- **Rebate membebani arus kas distributor kecil** karena mereka membayar penuh lebih dulu. Mulailah dengan sebagian subsidi (misalnya 50:50) dan dari distributor yang sudah terindikasi.
- **Salah tuduh merusak hubungan dagang.** Sistem hanya menyusun bukti. Keputusan sanksi tetap di tangan manusia, dan distributor berhak memberi penjelasan.
- **Konsumen tidak diberi tahu.** Produknya asli; memberinya peringatan hanya merugikan merek.

### Metrik

| Metrik | Rumus | Guna |
|---|---|---|
| Nilai subsidi bocor | unit terindikasi di luar wilayah × subsidi per unit | Angka untuk direksi |
| Rasio kebocoran per distributor | unit di luar wilayah ÷ unit dipindai | Menentukan siapa diperiksa lebih dulu |
| Waktu sampai terbukti | tanggal bukti kuat − tanggal kirim | Kecepatan sistem |
| Selisih harga marketplace | harga terendah yang tayang ÷ harga dasar | Dampak nyata di pasar |
| Tingkat scan | unit dipindai ÷ unit terkirim | Kesehatan data; bila rendah, metrik lain belum bisa dipercaya |

*Ilustrasi:* 10.000 unit per bulan × 15% bocor × subsidi Rp40.000 = **Rp60 juta per bulan** dari satu distributor.

### Status

✅ Silsilah pallet → karton → unit, surat jalan, radar wilayah, klaster karton (`GET /api/command-center/diversion`), pesan netral ke konsumen.
📐 Rebate berbasis scan, pemantauan harga marketplace, klaster per surat jalan.

---

## Kasus 2: Poin loyalti dan anti-fraud scan

### Inti masalah

QR di luar kemasan bisa dilihat semua orang: kasir, petugas gudang, bahkan orang yang memotret rak. Jadi **scan QR tidak membuktikan kepemilikan**, dan aturan apa pun yang dibangun di atas QR saja akan bocor.

### Solusi

**1. Dua kode untuk dua pertanyaan.**

| | QR hologram di luar | Kode gosok di dalam segel |
|---|---|---|
| Menjawab | "Apakah ini asli?" | "Apakah ini milik saya?" |
| Siapa yang boleh memakai | Siapa saja, kapan saja, gratis | Satu kali, oleh pembukanya |
| Menghasilkan poin | Tidak pernah | Ya |

Memindai sebelum membeli justru **didorong**, karena konsumen sedang memeriksa keaslian. Scan itu tidak membuka poin dan tidak ditandai sebagai fraud.

**2. Poin aktif bila dua bukti bertemu.**

```mermaid
stateDiagram-v2
  direction LR
  [*] --> terkunci : unit diproduksi
  terkunci --> tertunda : kode gosok benar
  tertunda --> aktif : bukti jual ada dan tidak ada anomali
  tertunda --> ditolak : terbukti fraud
  aktif --> ditolak : barang diretur
  aktif --> ditukar
  aktif --> kedaluwarsa
```

Bukti jualnya berbeda per kanal, dan ini bagian yang paling sering terlewat:

| Kanal | Bukti jual | Poin aktif |
|---|---|---|
| POS OwnStore | Serial berstatus `sold` dari kasir | Langsung |
| D2C / marketplace | Serial tercatat di order yang dikirim | Langsung |
| Indomaret, distributor | Tidak ada data penjualan | Setelah masa tunggu 7 hari, dengan batas klaim per akun |

**3. Satu unit, satu klaim.** Baris serial dikunci saat diklaim. Di prototipe, 20 klaim bersamaan dengan kode gosok yang sama menghasilkan tepat satu baris poin. Tabelnya menambahkan pengaman kedua di database (ringkasan dari [`db/schema.sql`](db/schema.sql)):

```sql
CREATE TABLE point_ledger (
  account_id   uuid NOT NULL REFERENCES loyalty_accounts (id),
  serial_id    bigint REFERENCES serials (id),  -- NULL untuk penukaran
  points       int NOT NULL,                    -- positif = dapat, negatif = tukar
  status       text NOT NULL,                   -- pending, active, rejected, expired
  proof        text,                            -- sale, atau waiting_period (kanal tanpa data)
  available_at timestamptz NOT NULL
  -- …
);
CREATE UNIQUE INDEX point_one_earn_per_serial ON point_ledger (serial_id)
  WHERE points > 0 AND status <> 'rejected';
```

**4. Saldo dihitung, tidak disimpan.** Saldo selalu jumlah dari buku besar, dan akunnya dikunci saat menukar. Dua penukaran pada detik yang sama tidak bisa memakai poin yang sama. Bila barangnya diretur, poinnya dibalik. Bila poin itu sudah telanjur ditukar, saldonya menjadi minus, sehingga membeli, menukar poin, lalu meretur tidak menghasilkan hadiah gratis.

### Bagaimana tiap modus digagalkan

| Modus | Yang terjadi |
|---|---|
| Kasir memindai QR di rak | Tidak dapat poin, karena tidak punya kode gosok |
| Kasir menggosok kode di rak | Segel rusak dan terlihat pembeli. Di OwnStore muncul `PIN_BEFORE_SALE` |
| Oknum menggosok, lalu barang tetap terjual | Klaim sebelum jam jual tidak dihitung, **pembeli asli tetap bisa klaim**, juga bila tokonya sedang offline |
| Segel dibuka di rak Indomaret, pembelinya datang belakangan | Orang kedua yang memegang kode gosok menahan poin orang pertama sampai diputuskan CS. Inilah guna masa tunggu 7 hari |
| Menebak 6 angka | Terkunci setelah 5 kali salah per perangkat, 20 kali per serial per hari |
| QR difotokopi ke produk palsu | Kode gosoknya tidak ikut; radar jarak dan jumlah perangkat menyala |
| Memulung kemasan bekas | Hanya berhasil bila pembeli tidak pernah klaim. Di kanal tanpa data dibatasi 5 klaim per akun per 30 hari |
| Membeli, mengambil poin, lalu meretur | Poin dibalik dalam transaksi yang sama dengan returnya |

Satu kejadian yang tampak seperti fraud padahal bukan: toko sedang offline, pembeli sudah menggosok kode di rumah. Sistem menjawab "menunggu data toko", lalu klaimnya selesai sendiri saat toko sync.

### Batas dan trade-off

- **Ongkos kemasan naik** untuk lapisan gosok dan pencetakan data variabel. Ini perlu penawaran vendor. Bila terlalu mahal, mulai dari SKU premium saja.
- **Langkah tambahan menurunkan jumlah klaim.** Itu harga dari poin yang bisa dipercaya. Cek keaslian tetap satu langkah tanpa registrasi.
- **Di Indomaret, pembuka segel belum tentu pembeli.** Orang bisa membukanya di toko tanpa membayar, tetapi itu sudah pencurian, bukan sekadar klik. Untuk hadiah bernilai besar, minta foto struk.
- **Anomali menahan poin, tidak menghanguskannya.** Pembeli asli yang QR-nya dikloning orang lain ikut tertahan sampai CS memutuskan. Itu pilihan sadar: poin yang telanjur ditukar sulit ditarik kembali, sedangkan poin yang tertahan bisa dilepas kapan saja. Beban kerja CS-nya harus dipantau.
- **Nomor HP belum diverifikasi.** Prototipe hanya memeriksa format nomornya, jadi batas 5 klaim per akun bisa diakali dengan nomor karangan. Satu unit tetap hanya menghasilkan poin satu kali. Verifikasi OTP wajib ada sebelum poin bisa ditukar hadiah sungguhan; cukup diminta saat menukar, supaya klaimnya tetap ringan.
- **Masa tunggu 7 hari mengecewakan pembeli jujur.** Tampilkan poinnya segera sebagai "tertunda" beserta tanggal aktifnya.

### Metrik

| Metrik | Rumus | Arah |
|---|---|---|
| Tingkat klaim tidak sah | klaim ditolak ÷ semua klaim | Turun |
| Pembeli asli yang tertolak | keluhan yang terbukti sah ÷ klaim ditolak | **Harus dipantau berpasangan** dengan metrik di atas |
| Tingkat klaim | unit diklaim ÷ unit terjual | Naik |
| Biaya poin per pembelian ulang | nilai poin ditukar ÷ pembelian ulang tambahan | Apakah programnya menguntungkan |
| Persentase pembeli kedua kali dalam 60 hari | anggota vs bukan anggota | Alasan program ini ada |

### Status

✅ QR bertanda tangan, kode gosok sekali pakai, kunci percobaan, klaim tertunda saat toko offline, `PIN_BEFORE_SALE`, `PIN_REUSED`.
✅ Akun anggota (nomor HP hanya disimpan sebagai HMAC), buku besar poin, masa tunggu, batas klaim, penukaran, peninjauan oleh CS, pembalikan saat retur (`/api/loyalty/*`).
📐 Kedaluwarsa poin (statusnya tersedia, aturannya belum ditetapkan), katalog dan pengiriman hadiah, notifikasi ke pembeli, aplikasinya sendiri. Nilai poin, masa tunggu, dan batas klaim masih usulan awal.

---

## Kasus 3: Iklan Instagram/TikTok → penjualan Indomaret

### Inti masalah

Iklan tercatat di Meta dan TikTok. Penjualan terjadi di kasir Indomaret yang datanya tidak kita miliki. **Melacak setiap pembeli satu per satu tidak mungkin**, dan solusi yang menjanjikan itu patut dicurigai. Pertanyaan yang bisa dijawab, dan yang sebenarnya dibutuhkan tim marketing, adalah: *berapa penjualan yang tidak akan terjadi tanpa iklan ini?*

### Solusi: tiga lapis yang saling mengoreksi

**Lapis 1. Jejak pasti untuk sebagian pembeli.** Kuncinya, voucher ditukar **di kemasan, bukan di kasir**, sehingga tidak perlu integrasi apa pun dengan Indomaret:

```mermaid
flowchart LR
  A[Iklan IG/TikTok<br/>click ID] --> B[Halaman promo<br/>nomor HP + persetujuan]
  B --> C[Voucher pribadi<br/>+ Indomaret terdekat]
  C --> D[Beli di Indomaret<br/>harga normal]
  D --> E[Scan + kode gosok<br/>dari halaman yang sama]
  E --> F[Cashback / poin cair]
  F -.-> G[(Iklan → pembelian<br/>terhubung)]
```

Yang diberi hadiah adalah **scan setelah membeli**, sehingga pembeli sendirilah yang menutup rantai datanya. Satu pertanyaan di layar scan ("Tahu produk ini dari mana?") menangkap pembeli yang tidak lewat tautan iklan.

**Lapis 2. Estimasi penjualan per rayon.** Setiap scan pemilik atas unit Indomaret dicatat sistem sebagai `INFERRED_SALE`, lengkap dengan DC asal, wilayah, dan waktunya. Digabung dengan pesanan ulang dari DC, terbentuk perkiraan penjualan mingguan:

```
perkiraan sell-out rayon = scan pemilik di rayon ÷ tingkat scan (dikalibrasi terhadap sell-in kumulatif)
```

**Lapis 3. Eksperimen geografis untuk sebab-akibat.** Dua lapis pertama hanya menunjukkan *siapa yang lewat iklan*. Orang itu bisa saja tetap membeli tanpa iklan. Karena itu:

1. Pasangkan rayon yang polanya mirip selama minimal 8 minggu terakhir.
2. Undi: satu rayon mendapat iklan, pasangannya tidak.
3. Jalankan 4–6 minggu, lebih lama dari siklus pesan ulang DC.
4. Hitung dampaknya terhadap jendela sama panjang tepat sebelum kampanye:

```
unit tambahan = (perubahan di rayon iklan) − (perubahan di rayon pembanding)
lift          = unit tambahan ÷ (baseline rayon iklan + perubahan di rayon pembanding)
iROAS         = unit tambahan × margin kotor per unit ÷ belanja iklan di rayon iklan
```

Ketiga lapis keluar dalam satu laporan, `GET /api/marketing/attribution`. Rumusnya ada di [`src/domain/attribution.ts`](src/domain/attribution.ts) dan diuji dengan data yang jawabannya dihitung tangan. Angka yang datanya belum cukup dijawab `null`, bukan nol, supaya "belum terukur" tidak terbaca sebagai "iklannya gagal".

Hasil lapis 3 lalu dipakai mengalibrasi lapis 1: bila eksperimen menunjukkan 1.200 unit tambahan sementara voucher hanya mencatat 300, setiap pembelian bervoucher mewakili sekitar 4 unit. Angka pengali ini dipakai untuk kampanye harian, dan diperbarui tiap kuartal.

### Data yang dibutuhkan

| Tabel | Isi penting |
|---|---|
| `ad_touchpoints` | click ID, kampanye, materi iklan, waktu, wilayah |
| `voucher_claims` | kode voucher, click ID, nomor HP (HMAC), wilayah, DC terdekat, masa berlaku, serial saat ditukar |
| `scans`, `serials` | serial, wilayah, waktu, DC asal |
| `ad_spend_daily`, `dc_orders_weekly` | belanja per rayon per hari, pesanan ulang DC per minggu |
| `ad_experiment_pairs` | pasangan rayon iklan dan pembandingnya, ditetapkan **sebelum** iklan tayang |

Satu voucher hanya bisa ditukar sekali, dan satu unit hanya bisa menukar satu voucher. Unit yang sudah terdaftar sebelum vouchernya terbit ditolak, karena pembelian itu bukan hasil dari iklan yang baru diklik.

### Batas dan trade-off

- **Yang memindai bukan cerminan semua pembeli.** Mereka cenderung lebih melek digital dan lebih suka promo. Karena itu lapis 1 tidak pernah dipakai sendirian.
- **Voucher menaikkan tingkat scan di rayon iklan**, sehingga lift bisa terlihat lebih besar daripada penjualan sebenarnya. Beri hadiah scan yang sama di rayon pembanding, dan cocokkan hasilnya dengan pesanan ulang DC.
- **Voucher bisa mensubsidi orang yang memang akan membeli.** Eksperimen mengungkapnya; batasi cashback untuk pembeli pertama.
- **Eksperimen ada harganya**: rayon pembanding sengaja tidak diberi iklan. Hasilnya juga kabur bila rayonnya sedikit atau iklannya kecil, jadi hitung dulu kenaikan terkecil yang bisa terdeteksi sebelum berbelanja.
- **Iklan merembes** ke rayon tetangga karena orang bepergian. Beri jarak antar-rayon.
- **Sell-in tertinggal dari sell-out** satu sampai beberapa minggu. Jangan menilai kampanye dari pesanan DC minggu yang sama.
- **Data pribadi** (UU No. 27/2022): persetujuan eksplisit di halaman promo, nomor HP di-hash, lokasi scan dibulatkan ±1 km, halaman promo hanya menyimpan wilayahnya, dan scan tetap bisa dipakai tanpa izin lokasi.
- **Geofencing promo dipertimbangkan, tetapi tidak dijadikan lapis utama.** Ia butuh izin lokasi latar belakang yang menurunkan partisipasi dan berisiko terhadap UU PDP, berada di dekat gerai tidak membuktikan pembelian, dan eksperimen per rayon sudah menjawab sebab-akibat dengan biaya lebih kecil. Geofencing tetap bisa dipakai sebagai pemicu notifikasi di aplikasi loyalti yang sudah diizinkan konsumen, bukan sebagai alat ukur atribusi.
- **Jalan yang lebih murah tetap dicoba dulu:** minta laporan sell-out mingguan per toko ke Indomaret sebagai bagian dari negosiasi dagang. Satu berkas CSV per minggu mengalahkan model statistik apa pun.

### Metrik

| Metrik | Guna |
|---|---|
| **iROAS** beserta rentang ketidakpastiannya | Tambah, tahan, atau hentikan anggaran |
| Biaya per pembelian terverifikasi | Membandingkan materi iklan dari hari ke hari |
| Tingkat scan per rayon | Apakah lapis 2 bisa dipercaya |
| Persentase pembeli baru | Iklan menambah pelanggan, atau hanya memberi diskon ke pelanggan lama |

*Ilustrasi:* belanja Rp100 juta, kenaikan bersih 1.200 unit, margin kotor Rp90.000 → iROAS = **1,08**. Nyaris impas, jadi keputusan yang wajar adalah menahan anggaran dan menguji materi iklan lain, bukan menambah.

### Status

✅ Scan pemilik sebagai bukti sell-out di kanal tanpa data, estimasi stok dan laju jual per DC, wilayah scan.
✅ Pencatatan klik iklan, voucher pribadi yang ditukar di kemasan, laporan voucher, tingkat scan, perkiraan sell-out, lift, dan iROAS (`/api/marketing/*`).
📐 Halaman promonya sendiri, impor otomatis dari Meta/TikTok dan pesanan DC (saat ini tabelnya diisi lewat SQL), pencairan cashback, rentang ketidakpastian iROAS, pertanyaan "tahu dari mana?".

---

## Kasus 4: POS offline dan split-brain stok

### Inti masalah

Toko yang terputus dan server sama-sama yakin memiliki unit terakhir. Selama jaringan putus, keduanya tidak mungkin sepakat. Yang bisa dipilih hanyalah **siapa yang boleh terus melayani**, dan **bagaimana memperbaiki akibatnya**. Pilihan saya: kasir tidak pernah berhenti melayani, dan server yang menyesuaikan diri.

### Solusi

**1. Cegah: persempit jendela konfliknya.**

- POS mengirim detak tiap menit. Setelah 5 menit tanpa detak, stok toko itu **otomatis ditutup** untuk kanal online.
- Toko baru dibuka lagi setelah antrean transaksinya **kosong**. Sekadar tersambung tidak cukup, karena angka stok di server masih basi.
- `online_buffer`: beberapa unit terakhir di toko tidak ditawarkan online. Patokan awalnya adalah laju jual toko di jam sibuk × 5 menit, dibulatkan ke atas.

**2. Kasir bekerja penuh tanpa internet.** Perangkat menyimpan daftar serial yang sah dijual di toko itu (`GET /api/pos/:store/snapshot`), memvalidasi barcode dan hologram secara lokal, lalu menaruh struk di antrean dengan UUID buatannya sendiri.

**3. Selesaikan saat toko kembali online.**

```mermaid
flowchart TD
  A[Struk offline tiba] --> B{UUID pernah diterima?}
  B -- ya --> C[Kembalikan jawaban lama.<br/>Stok & uang tidak berubah]
  B -- belum --> D[Catat penjualan: barang dan uang<br/>sudah berpindah tangan]
  D --> E{Unit itu sudah dijanjikan<br/>ke order online?}
  E -- tidak --> F[Selesai]
  E -- ya --> G[Pilih yang mengalah:<br/>belum bayar dulu, lalu yang terbaru]
  G --> H{Ada stok di lokasi lain?}
  H -- ada --> I[Alihkan otomatis.<br/>Pelanggan tidak terganggu]
  H -- habis --> J[Order kembali ke antrean<br/>+ tiket untuk CS]
```

### Kenapa ini adil

| Pihak | Perlakuan | Alasan |
|---|---|---|
| Pembeli di toko | Penjualannya tidak pernah dibatalkan | Barang sudah dibawa pulang |
| Pembeli online, ada stok lain | Dialihkan tanpa perlu tahu | Yang ia beli adalah produknya, bukan unit dari rak tertentu |
| Pembeli online, stok habis | Dihubungi, lalu **memilih sendiri**: menunggu dengan kepastian tanggal, ganti produk, atau refund penuh. Semuanya disertai kompensasi | Kesalahan ada di pihak kita |
| Sesama pembeli online | Yang membayar lebih dulu dilindungi paling akhir | Aturannya bisa dijelaskan dalam satu kalimat |

Usulan SLA: pengalihan otomatis seketika saat sync, CS menghubungi dalam 1 jam kerja, dan refund otomatis bila 24 jam tanpa jawaban. Begitu stok masuk, order berbayar yang menunggu langsung dialokasikan, dimulai dari yang paling lama.

### Yang sering terlupa di lapangan

| Kejadian | Penanganan |
|---|---|
| Server selesai memproses, tetapi jawabannya hilang | Dikirim ulang dengan UUID sama, dijawab `duplicate` |
| Aplikasi crash, kasir mengetik ulang struknya | UUID baru, tetapi serialnya sudah `sold`: stok tidak dipotong lagi, dan ada tiket untuk memeriksa tagihan ganda |
| Jam tablet salah | Waktu di masa depan dipotong ke waktu server; waktu terima selalu dicatat terpisah |
| Unit yang sedang ditarik telanjur terjual | Penjualan dicatat, dibuatkan tiket penarikan prioritas tinggi |
| Tablet rusak sebelum sempat sync | **Belum tertangani.** Perlu cadangan antrean ke perangkat kedua di toko |
| QRIS dinamis tidak jalan tanpa internet | **Keputusan bisnis.** Saat offline terima tunai atau EDC bersambungan sendiri, jangan menerima tangkapan layar sebagai bukti bayar |

### Batas dan trade-off

- **Konflik tidak bisa dihilangkan, hanya diperkecil.** Masih ada celah sampai 5 menit sebelum toko terdeteksi offline, ditambah order yang sudah dialokasikan ke toko itu sebelumnya.
- **Buffer dan penutupan otomatis mengorbankan penjualan online.** Semakin besar buffer, semakin jarang konflik, tetapi semakin banyak stok yang menganggur. Titik tengahnya dihitung dari data: margin yang hilang karena buffer dibandingkan biaya satu order bermasalah.
- **Alternatif yang ditolak:** menghentikan kasir saat offline (melindungi angka, mengorbankan pelanggan yang berdiri di depan kita), dan membatalkan order online otomatis (cepat, tetapi pelanggan yang sudah membayar diperlakukan paling buruk).

### Metrik

| Metrik | Rumus | Usulan target awal |
|---|---|---|
| Order online tergeser | order tergeser ÷ order dari stok toko | < 0,5% |
| **Selesai otomatis** | dialihkan ÷ tergeser | > 80% |
| Waktu penyelesaian sisanya | tiket ditutup − tiket dibuka | < 24 jam |
| Transaksi kasir gagal saat offline | — | 0 |
| Umur antrean offline (persentil 95) | waktu terima − waktu kejadian | Memantau toko berjaringan buruk |
| Penjualan online yang hilang karena buffer | permintaan ditolak saat toko masih punya stok | Bahan menyetel buffer |

### Status

✅ Semua bagian "cegah" dan "selesaikan", idempotensi empat lapis, tiket rekonsiliasi, alokasi ulang otomatis.
📐 Aplikasi kasirnya sendiri (ada versi mini di [`scripts/demo.ts`](scripts/demo.ts)), notifikasi ke pelanggan, refund otomatis 24 jam.

---

## Asumsi yang ingin saya konfirmasi ke tim

1. Apakah kemasan bisa ditambah kode gosok di dalam segel, dan berapa biayanya per unit?
2. Apakah kontrak distributor saat ini memuat batas wilayah dan sanksinya? Tanpa itu, bukti sekuat apa pun tidak bisa ditindaklanjuti.
3. Apakah Indomaret bersedia memberi laporan sell-out berkala, walau hanya mingguan?
4. Seberapa sering dan seberapa lama gerai benar-benar offline? Ini menentukan besar buffer.
5. Siapa yang berwenang menutup tiket rekonsiliasi yang menyangkut uang?

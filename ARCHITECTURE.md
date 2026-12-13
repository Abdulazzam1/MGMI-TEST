# Arsitektur

Dokumen ini menjelaskan bentuk sistem, skema data, dan alasan di balik setiap keputusan penting. Untuk menjalankannya lihat [README.md](README.md); untuk empat kasus bisnis lihat [PRODUCT_DEFENSE.md](PRODUCT_DEFENSE.md).

## Ringkasan keputusan

| Pertanyaan | Keputusan | Alasan singkat |
|---|---|---|
| Bentuk sistem | Satu aplikasi modular, satu database | Order, stok, dan serial harus berubah dalam satu transaksi |
| Database | PostgreSQL 17 | Row lock, constraint, dan partial index menegakkan aturan di tempat datanya berada |
| Anti-overselling | `SELECT … FOR UPDATE` + `CHECK` | Baris stok diperebutkan; menunggu sebentar lebih murah daripada mengulang |
| Kapan stok ditahan | Saat order **dibuat**, dengan batas waktu 15 menit | Tidak ada dua pelanggan yang sama-sama membayar unit terakhir |
| Idempotensi | Kunci unik di transaksi yang sama dengan efeknya | Tidak ada celah antara "sudah diproses" dan "sudah dicatat" |
| Penjualan offline | Diterima sebagai **fakta**, tidak pernah ditolak | Barang dan uang sudah berpindah tangan; server hanya bisa menyesuaikan diri |
| Keaslian produk | QR bertanda tangan + kode gosok di dalam segel | QR membuktikan asal, kode gosok membuktikan kepemilikan |

## Komponen

```mermaid
flowchart LR
  subgraph Klien
    C[Konsumen<br/>scan hologram]
    M[D2C & marketplace]
    P[POS OwnStore<br/>antrean offline]
    W[Gudang & logistik]
    O[Tim supply chain & CS]
  end

  subgraph API[API Express + TypeScript]
    V[Verifikasi<br/>& radar anti-fraud]
    S[Serial & agregasi<br/>pallet, karton, unit]
    R[Order & reservasi]
    Y[Sync POS<br/>& rekonsiliasi]
    K[Command center]
    J[Penyapu berkala<br/>hold kedaluwarsa, alokasi ulang]
  end

  L[[Mesin stok<br/>satu-satunya pintu ubah stok]]
  D[(PostgreSQL 17)]

  C --> V
  W --> S
  M --> R
  P --> Y
  O --> K
  V --> L
  S --> L
  R --> L
  Y --> L
  J --> R
  L --> D
  K --> D
```

Semua perubahan stok melewati [`stock.ts`](src/services/stock.ts), dan semua perubahan status serial melewati `transitionSerials` di [`serials.ts`](src/services/serials.ts). Dua pintu tunggal inilah yang membuat invarian di bawah bisa dijaga.

| Berkas | Isi |
|---|---|
| [`src/domain/`](src/domain) | Aturan murni tanpa database: dua state machine dan aturan anomali |
| [`src/services/`](src/services) | Alur bisnis; setiap fungsi tulis = satu transaksi |
| [`src/lib/`](src/lib) | Idempotensi, tanda tangan hologram, jarak geografis |
| [`src/db/`](src/db) | Pool, transaksi dengan pengulangan otomatis, PostgreSQL bawaan |
| [`src/http/app.ts`](src/http/app.ts) | Validasi masukan (Zod) dan pemetaan error |
| [`db/schema.sql`](db/schema.sql) | Skema, constraint, trigger, dan view audit |

### Kenapa bukan microservices

Penjualan POS mengubah pembayaran, stok, serial, dan mungkin order online milik orang lain, sekaligus. Dalam satu database itu satu transaksi. Dipecah menjadi beberapa layanan, itu menjadi saga dengan kompensasi, dan setiap kegagalan di tengahnya adalah stok yang salah. Batas modul sudah ada di kode; yang pertama layak dipisah nanti adalah verifikasi konsumen, karena pola bebannya berbeda (ramai saat promo, mayoritas hanya membaca).

## Model data

**Serialisasi, distribusi, dan verifikasi**

```mermaid
erDiagram
  PRODUCTS ||--o{ BATCHES : "diproduksi sebagai"
  BATCHES ||--o{ PALLETS : ""
  PALLETS ||--o{ CARTONS : berisi
  CARTONS ||--o{ SERIALS : berisi
  CARTONS ||--o{ SHIPMENT_CARTONS : ""
  SHIPMENTS ||--o{ SHIPMENT_CARTONS : memuat
  LOCATIONS ||--o{ SERIALS : "penguasaan terakhir"
  LOCATIONS ||--o{ TERRITORIES : "wilayah jual resmi"
  REGIONS ||--o{ TERRITORIES : ""
  SERIALS ||--o{ SERIAL_EVENTS : riwayat
  SERIALS ||--o{ SCANS : dipindai
  SERIALS ||--o{ ANOMALIES : dicurigai

  SERIALS {
    bigint id PK
    text code UK "acak, tidak berurutan"
    bigint carton_id FK "karton ASAL, tetap"
    enum status "produced .. verified"
    bigint current_location_id FK
    bool quarantined
    timestamptz sold_at
    timestamptz verified_at
  }
  SCANS {
    bigint serial_id FK "NULL = kode palsu"
    text device_id
    text region_code FK
    text pin_result "none, ok, wrong, locked"
    text verdict
  }
  ANOMALIES {
    bigint serial_id FK
    text type
    text severity
    int occurrences
  }
```

**Stok, order, dan POS**

```mermaid
erDiagram
  STOCK_LEVELS ||--o{ STOCK_LEDGER : "dijelaskan oleh"
  STOCK_LEVELS ||--o{ RESERVATIONS : ""
  ORDERS ||--o{ RESERVATIONS : menahan
  ORDERS ||--|{ ORDER_LINES : ""
  ORDERS ||--o{ ORDER_EVENTS : riwayat
  ORDERS ||--o{ PAYMENTS : dibayar
  ORDERS ||--o{ RECONCILIATION_CASES : "butuh keputusan"
  POS_TRANSACTIONS ||--o| PAYMENTS : dibayar
  POS_TRANSACTIONS ||--|{ POS_TRANSACTION_ITEMS : ""
  SERIALS ||--o{ POS_TRANSACTION_ITEMS : terjual

  STOCK_LEVELS {
    bigint product_id PK
    bigint location_id PK
    int on_hand "CHECK >= 0"
    int reserved "CHECK >= 0"
    int quarantine "CHECK >= 0"
    int online_buffer
    int min_stock
    int lead_time_days
  }
  STOCK_LEDGER {
    int delta_on_hand
    int delta_reserved
    int delta_quarantine
    text reason
    text ref_id
    timestamptz occurred_at "kapan terjadi"
    timestamptz recorded_at "kapan server tahu"
  }
  ORDERS {
    uuid id PK
    enum status "created .. cancelled"
    timestamptz hold_expires_at
  }
  RESERVATIONS {
    uuid order_id FK
    bigint location_id FK
    int qty
    enum status "held .. released"
  }
  POS_TRANSACTIONS {
    uuid client_txn_id PK "dari perangkat kasir"
    text payload_hash
    jsonb result "dikirim ulang saat retry"
  }
  PAYMENTS {
    text provider_ref UK
    bigint amount_idr
    text status "captured, refund_pending"
  }
```

Tabel `idempotency_keys` berdiri sendiri, jadi tidak digambar. Skema lengkap beserta penjelasan per kolom ada di [`db/schema.sql`](db/schema.sql).

### Pilihan desain data yang perlu dijelaskan

**Stok disimpan dua kali, dengan sengaja.** `serials` adalah kebenaran per unit fisik. `stock_levels` adalah jumlahnya, yang bisa dikunci dalam satu baris. Menghitung jutaan serial di bawah lock setiap kali ada checkout tidak akan sanggup. Risikonya adalah keduanya berbeda, jadi ada empat sumber yang dibandingkan terus-menerus oleh view `stock_drift`:

```
on_hand    = jumlah serial in_warehouse/distributed di lokasi itu = Σ ledger
quarantine = jumlah serial yang ditahan                           = Σ ledger
reserved   = Σ reservasi aktif                                    = Σ ledger
```

View ini harus selalu kosong. Setiap tes yang menyentuh database memeriksanya setelah selesai.

**Definisi stok.** `on_hand` adalah semua unit fisik, termasuk yang dipesan dan dikarantina.

- `ATP = on_hand − reserved − quarantine`
- `ATP online = ATP − online_buffer`, dan **0** bila POS toko itu sedang offline

**Karton asal tidak pernah diubah.** Saat karton dibuka, hubungan unit ke karton tetap disimpan sebagai sejarah pengemasan. Lokasi terkini adalah kolom lain. Tanpa pemisahan ini, bukti kebocoran distributor hilang begitu karton dibuka, padahal saat itulah buktinya dibutuhkan.

**Dua waktu di setiap peristiwa.** `occurred_at` adalah waktu kejadian (bisa dari jam tablet kasir), `recorded_at` adalah waktu server mengetahuinya. Pada sistem offline-first keduanya bisa berbeda berjam-jam, dan laporan penjualan harus memakai yang pertama.

## Siklus hidup

### Serial

```mermaid
stateDiagram-v2
  direction LR
  [*] --> produced
  produced --> in_warehouse : pallet diterima
  in_warehouse --> distributed : surat jalan / kurir
  distributed --> sold : POS, order, atau scan pemilik
  sold --> verified : kode gosok benar
  verified --> [*]
```

Alurnya linear, tanpa jalan mundur. Aturan ini ditulis di TypeScript supaya pesan errornya jelas, dan diulang sebagai trigger PostgreSQL supaya `UPDATE` manual pun tidak bisa melompat. Satu tes memastikan keduanya sepakat untuk semua 20 pasangan status.

**Karantina dan kecurigaan bukan status**, melainkan atribut terpisah, karena bisa terjadi di tahap mana pun. Bila dijadikan status, kita kehilangan informasi sedang di tahap mana unit itu sebelum ditahan.

### Order

```mermaid
stateDiagram-v2
  direction LR
  [*] --> created : stok ditahan 15 menit
  created --> paid : pembayaran masuk
  paid --> allocated : reservasi disahkan
  allocated --> fulfilled : unit diambil (FEFO) dan dikirim
  allocated --> paid : stok hilang, antre lagi
  created --> cancelled : batal / lewat batas waktu
  paid --> cancelled : batal + refund
  allocated --> cancelled : batal + refund
  fulfilled --> [*]
  cancelled --> [*]
```

Panah `allocated → paid` disengaja. Stok yang sudah dijanjikan bisa hilang karena terjual di toko yang offline atau dikarantina. Pembayarannya tetap sah, jadi order kembali mengantre, bukan dibatalkan diam-diam.

## Strategi konkurensi

### Pesimistik untuk yang diperebutkan, optimistik untuk sisanya

| Objek | Mekanisme | Kenapa |
|---|---|---|
| Baris stok | `SELECT … FOR UPDATE` | Saat flash sale, ratusan order menyentuh baris yang sama. Locking optimistik membuat hampir semuanya gagal lalu mengulang |
| Order | `FOR UPDATE` | Bayar, batal, dan kedaluwarsa bisa datang pada detik yang sama |
| Serial | `FOR UPDATE` + `UPDATE … WHERE status = <status lama>` | Pengaman kedua bila ada jalur kode yang lupa mengunci |
| Kiriman ulang | Primary key | Kiriman kembar menunggu yang pertama selesai, lalu menerima jawaban yang sama |
| Jaring terakhir | `CHECK (reserved + quarantine <= on_hand)` | Bug aplikasi menjadi transaksi gagal, bukan overselling |

Level isolasinya `READ COMMITTED`. `SERIALIZABLE` juga benar, tetapi di baris yang panas ia menukar waktu tunggu dengan transaksi gagal yang harus diulang, dan lebih sulit dijelaskan saat ada insiden.

### Urutan kunci

Deadlock terjadi bila dua transaksi mengunci hal yang sama dengan urutan berbeda. Seluruh aplikasi memakai satu urutan:

```
kunci idempotensi → order → stok (product_id, location_id) → serial (id)
```

Ada satu tempat yang harus melanggarnya: sync POS sudah memegang stok ketika perlu menggeser reservasi milik order online. Di sana dipakai `FOR UPDATE SKIP LOCKED`: order yang sedang diproses dilewati, tidak ditunggu. Bila yang tersisa tidak cukup, seluruh transaksi diulang. Deadlock yang tetap lolos diulang otomatis hingga lima kali oleh `withTransaction`.

### Alokasi order

```mermaid
sequenceDiagram
  autonumber
  participant A as Pelanggan A
  participant B as Pelanggan B
  participant API
  participant DB as PostgreSQL

  A->>API: POST /orders (Idempotency-Key: k1)
  B->>API: POST /orders (Idempotency-Key: k2)
  API->>DB: A: BEGIN, simpan k1, SELECT stok FOR UPDATE
  API->>DB: B: BEGIN, simpan k2, SELECT stok FOR UPDATE
  Note over DB: B menunggu, A memegang kunci
  API->>DB: A: ATP = 1, reserved + 1, tulis ledger, COMMIT
  DB-->>API: B: kunci didapat, membaca ATP = 0
  API->>DB: B: ROLLBACK (k2 ikut hilang, boleh dicoba lagi)
  API-->>A: 201 created, bayar dalam 15 menit
  API-->>B: 409 INSUFFICIENT_STOCK
```

### Sync POS dan split-brain

```mermaid
sequenceDiagram
  autonumber
  participant K as Kasir (offline)
  participant API
  participant DB as PostgreSQL
  participant CS as Tim CS

  K->>K: Jual unit terakhir, simpan ke antrean + UUID
  Note over API,DB: Server mengira unit masih ada,<br/>order online mendapat unit itu
  K->>API: Online lagi: POST /pos/sync
  API->>DB: INSERT pos_transactions (UUID = primary key)
  alt UUID sudah ada
    DB-->>API: jawaban lama yang tersimpan
    API-->>K: duplicate, hapus dari antrean
  else pertama kali
    API->>DB: kunci stok → serial, hitung kekurangan
    API->>DB: lepas reservasi: belum bayar dulu, lalu yang terbaru
    API->>DB: on_hand − 1, serial → sold
    alt ada stok di lokasi lain
      API->>DB: reservasi pindah lokasi, pelanggan tidak terganggu
    else stok habis
      API->>DB: order → paid, buka tiket
      API-->>CS: PAID_ORDER_WITHOUT_STOCK
    end
    API-->>K: applied, hapus dari antrean
  end
```

Empat lapis yang mencegah potong stok atau tagihan ganda, masing-masing untuk kejadian berbeda:

| Kejadian | Pengaman |
|---|---|
| Jawaban server hilang, antrean dikirim ulang | `client_txn_id` adalah primary key |
| Kasir mengetik ulang struk setelah aplikasi crash (UUID baru) | Serial sudah `sold`, stok tidak dipotong lagi |
| Uang QRIS yang sama tercatat di dua struk | `payments.provider_ref` unik |
| ID sama, isi berubah | `payload_hash` berbeda, dibuatkan tiket |

Server **tidak pernah menagih** saat sync. Ia hanya mencatat pembayaran yang sudah terjadi di kasir.

## Verifikasi hologram

Setiap kemasan punya dua kode:

| | QR hologram (luar) | Kode gosok (dalam segel) |
|---|---|---|
| Isi | `KODE.TANDA_TANGAN` | 6 angka |
| Siapa yang bisa melihat | Siapa saja yang memegang atau memotret kemasan | Hanya yang membuka segel |
| Membuktikan | Kode ini kami yang menerbitkan | Orang ini memegang produknya |
| Cara dibuat | HMAC-SHA256 atas kode serial | HMAC dengan tujuan berbeda; tidak disimpan di database |

Tanda tangan menolak kode karangan, tetapi **tidak** mencegah QR asli difotokopi. Itulah tugas radar di [`anomaly-rules.ts`](src/domain/anomaly-rules.ts):

| Sinyal | Pemicu (bisa diatur lewat environment) |
|---|---|
| `IMPOSSIBLE_TRAVEL` | Dua scan berjarak > 50 km dengan kecepatan tersirat > 900 km/jam |
| `MANY_DEVICES` | Lebih dari 5 perangkat dalam 72 jam, menangkap kloning di kota yang sama |
| `NOT_RELEASED` | Unit dipindai konsumen padahal belum keluar gudang |
| `QUARANTINED_UNIT` | Unit yang ditahan atau ditarik ternyata beredar |
| `PIN_BEFORE_SALE` | Segel dibuka sebelum tercatat terjual |
| `PIN_REUSED`, `PIN_BRUTE_FORCE` | Kode gosok dipakai orang kedua, atau ditebak berulang kali |
| `OUT_OF_TERRITORY` | Dipindai di luar wilayah distributor; **tidak** ditampilkan ke konsumen |

Tiga keputusan yang tidak langsung terlihat:

1. **Setiap scan mengunci baris serialnya.** Tanpa itu, dua scan pada detik yang sama dari dua kota tidak saling melihat dan keduanya lolos.
2. **Kode gosok yang benar mengalahkan kecurigaan kloning.** Tanpa aturan ini, satu foto QR yang disebar cukup untuk membuat pembeli asli ditolak.
3. **Koordinat dibulatkan dua desimal (±1 km).** Cukup untuk radar antarkota, tidak cukup untuk melacak rumah orang. Lokasi bersifat opsional.

## Command center

| Endpoint | Cara menghitung |
|---|---|
| `GET /api/command-center/stock` | Laju jual 14 hari dari ledger, dibagi umur data sebenarnya. `Days of Inventory = ATP / laju jual`. `CRITICAL` bila di bawah stok minimum atau tidak cukup sampai lead time |
| `GET /api/command-center/diversion` | Persentase unit di luar wilayah per distributor, dan karton dengan ≥ 3 unit yang muncul bersama di wilayah asing |
| `GET /api/command-center/anomalies` | Satu tiket per serial per jenis, diurutkan menurut keparahan |
| `GET /api/command-center/cases` | Konflik stok dan uang yang menunggu keputusan manusia |
| `GET /api/command-center/stock-drift` | Audit invarian; harus selalu `[]` |

Stok di distributor dan modern trade ditandai `estimated: true`. Angkanya adalah barang masuk dikurangi penjualan yang terbukti lewat scan, jadi cenderung lebih tinggi dari kenyataan karena tidak semua pembeli memindai.

## Pemilihan teknologi

| Pilihan | Alasan | Yang tidak dipilih |
|---|---|---|
| PostgreSQL | Semua jaminan inti (row lock, `SKIP LOCKED`, constraint, trigger) tersedia di satu tempat | MongoDB: transaksi multi-dokumen ada, tetapi tanpa foreign key, dan konflik tulis langsung gagal alih-alih menunggu giliran. Redis untuk stok: cepat, tetapi menambah sumber kebenaran kedua |
| SQL langsung (`pg`) | Urutan dan jenis lock adalah inti desain, jadi harus terbaca di kode | ORM: menyembunyikan justru bagian yang dinilai paling penting |
| TypeScript + Zod | Masukan diperiksa di tepi, tipe dijamin di dalam | |
| Express 5 | Tipis dan dikenal semua orang; error async tertangani sendiri | NestJS: struktur berlebih untuk ukuran ini |
| Vitest + PostgreSQL bawaan npm | Reviewer tanpa Docker tetap menguji lock yang sesungguhnya | SQLite / PGlite: tidak punya row lock antarkoneksi, sehingga tes race-nya akan hijau tanpa membuktikan apa pun |

## Batas skala dan langkah berikutnya

Semua order untuk satu SKU di satu gudang diproses bergiliran. Itu harga dari jaminan anti-overselling. Belum ada uji beban, jadi angka throughput-nya belum diketahui. Bila satu SKU menjadi titik macet, urutan langkahnya:

1. Ukur dulu waktu tunggu lock per SKU.
2. Persingkat transaksi: validasi dan pembacaan harga dipindah ke luar lock.
3. Pecah baris stok SKU panas menjadi beberapa ember, lalu gabungkan saat menipis.
4. Antrean per SKU di depan database untuk flash sale yang terjadwal.

`scans`, `serial_events`, dan `stock_ledger` hanya bertambah. Ketiganya dipartisi per bulan sebelum mencapai puluhan juta baris, dan laporan berat dipindahkan ke replika baca.

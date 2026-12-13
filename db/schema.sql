-- =============================================================================
-- MGMI Omnichannel Core: skema PostgreSQL 17
--
-- Prinsip:
--  1. `serials` adalah kebenaran per unit fisik, `stock_levels` adalah proyeksi
--     jumlahnya yang bisa dikunci murah. Keduanya selalu berubah dalam transaksi
--     yang sama, dan selisihnya bisa diaudit (lihat view stock_drift).
--  2. Aturan yang tidak boleh dilanggar ditegakkan di database (CHECK, UNIQUE,
--     trigger), bukan hanya di kode aplikasi.
--  3. Riwayat bersifat append-only: serial_events, stock_ledger, order_events, returns.
-- =============================================================================

CREATE TYPE serial_status   AS ENUM ('produced', 'in_warehouse', 'distributed', 'sold', 'verified', 'returned');
CREATE TYPE order_status    AS ENUM ('created', 'paid', 'allocated', 'fulfilled', 'cancelled');
CREATE TYPE location_type   AS ENUM ('WAREHOUSE', 'HUB', 'STORE', 'DISTRIBUTOR', 'MODERN_TRADE');
CREATE TYPE reservation_status AS ENUM ('held', 'allocated', 'consumed', 'released');

-- ---------------------------------------------------------------- Master data --

CREATE TABLE regions (
  code text PRIMARY KEY,
  name text NOT NULL,
  lat  double precision NOT NULL,
  lng  double precision NOT NULL
);

CREATE TABLE products (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku       text NOT NULL UNIQUE,
  barcode   text NOT NULL UNIQUE,
  name      text NOT NULL,
  price_idr bigint NOT NULL CHECK (price_idr > 0),
  -- Margin kotor per unit, untuk menilai apakah iklan menghasilkan (iROAS).
  gross_margin_idr bigint NOT NULL CHECK (gross_margin_idr > 0)
);

CREATE TABLE locations (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code                 text NOT NULL UNIQUE,
  name                 text NOT NULL,
  type                 location_type NOT NULL,
  region_code          text NOT NULL REFERENCES regions (code),
  -- Boleh menjadi sumber pemenuhan order online?
  sells_online         boolean NOT NULL DEFAULT false,
  fulfillment_priority int NOT NULL DEFAULT 100,
  -- false = penjualan di titik ini tidak terlihat sistem (distributor, Indomaret).
  sellout_visible      boolean NOT NULL DEFAULT true,
  -- Hanya relevan untuk STORE: kapan POS terakhir online dengan antrean kosong.
  last_heartbeat_at    timestamptz
);

-- Wilayah jual resmi distributor / jaringan modern trade.
CREATE TABLE territories (
  location_id bigint NOT NULL REFERENCES locations (id),
  region_code text   NOT NULL REFERENCES regions (code),
  PRIMARY KEY (location_id, region_code)
);

-- ------------------------------------------- Serialisasi & agregasi (Pilar A) --

CREATE TABLE batches (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_no    text NOT NULL UNIQUE,
  product_id  bigint NOT NULL REFERENCES products (id),
  produced_on date NOT NULL,
  expires_on  date NOT NULL,
  CHECK (expires_on > produced_on)
);

CREATE SEQUENCE sscc_seq;

CREATE TABLE pallets (
  id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sscc     text NOT NULL UNIQUE,
  batch_id bigint NOT NULL REFERENCES batches (id)
);

CREATE TABLE cartons (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sscc      text NOT NULL UNIQUE,
  pallet_id bigint NOT NULL REFERENCES pallets (id)
);
CREATE INDEX cartons_pallet_idx ON cartons (pallet_id);

CREATE TABLE serials (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code                text NOT NULL UNIQUE,
  product_id          bigint NOT NULL REFERENCES products (id),
  batch_id            bigint NOT NULL REFERENCES batches (id),
  -- Karton ASAL saat dikemas. Tidak pernah diubah, meski karton sudah dibuka,
  -- karena inilah bukti rantai unit -> karton -> pallet -> pengiriman.
  carton_id           bigint NOT NULL REFERENCES cartons (id),
  status              serial_status NOT NULL DEFAULT 'produced',
  -- Penguasaan terakhir yang diketahui sistem (tetap terisi setelah terjual).
  current_location_id bigint REFERENCES locations (id),
  quarantined         boolean NOT NULL DEFAULT false,
  sold_at             timestamptz,
  sold_channel        text,
  sold_ref            text,
  verified_at         timestamptz,
  verified_device_id  text,
  CHECK (status = 'produced' OR current_location_id IS NOT NULL),
  CHECK ((status IN ('sold', 'verified')) = (sold_at IS NOT NULL)),
  CHECK ((status = 'verified') = (verified_at IS NOT NULL))
);
CREATE INDEX serials_carton_idx ON serials (carton_id);
CREATE INDEX serials_sold_ref_idx ON serials (sold_ref) WHERE sold_ref IS NOT NULL;
-- Dipakai saat picking FEFO: hanya unit yang masih ada di rak/gudang.
CREATE INDEX serials_pickable_idx ON serials (product_id, current_location_id)
  WHERE status IN ('in_warehouse', 'distributed');

-- Lapis kedua state machine: UPDATE manual dari psql pun tidak bisa melompat.
CREATE FUNCTION enforce_serial_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'produced'     AND NEW.status = 'in_warehouse')
    OR (OLD.status = 'in_warehouse' AND NEW.status = 'distributed')
    OR (OLD.status = 'distributed'  AND NEW.status = 'sold')
    OR (OLD.status = 'sold'         AND NEW.status = 'verified')
    -- Satu-satunya jalan mundur: retur. Dari sini unit harus masuk lewat gudang lagi.
    OR (OLD.status = 'sold'         AND NEW.status = 'returned')
    OR (OLD.status = 'verified'     AND NEW.status = 'returned')
    OR (OLD.status = 'returned'     AND NEW.status = 'in_warehouse')
  ) THEN
    RAISE EXCEPTION 'ILLEGAL_SERIAL_TRANSITION: % -> % (serial %)', OLD.status, NEW.status, OLD.code
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER serials_transition_guard BEFORE UPDATE OF status ON serials
  FOR EACH ROW EXECUTE FUNCTION enforce_serial_transition();

CREATE TABLE serial_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  serial_id   bigint NOT NULL REFERENCES serials (id),
  from_status serial_status,             -- NULL = serial lahir
  to_status   serial_status NOT NULL,    -- sama dengan from_status = pindah lokasi saja
  location_id bigint REFERENCES locations (id),
  ref_type    text NOT NULL,
  ref_id      text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),  -- waktu kejadian (bisa dari jam POS)
  recorded_at timestamptz NOT NULL DEFAULT now()   -- waktu server mencatat
);
CREATE INDEX serial_events_serial_idx ON serial_events (serial_id, id);

CREATE TABLE shipments (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_no      text NOT NULL UNIQUE,
  from_location_id bigint NOT NULL REFERENCES locations (id),
  to_location_id   bigint NOT NULL REFERENCES locations (id),
  shipped_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (from_location_id <> to_location_id)
);
CREATE TABLE shipment_cartons (
  shipment_id bigint NOT NULL REFERENCES shipments (id),
  carton_id   bigint NOT NULL REFERENCES cartons (id),
  PRIMARY KEY (shipment_id, carton_id)
);
CREATE INDEX shipment_cartons_carton_idx ON shipment_cartons (carton_id);

-- ------------------------------------------------ Scan konsumen & anti-fraud --

-- Anggota program poin. Nomor HP hanya disimpan sebagai HMAC: cukup untuk mengenali
-- orang yang sama, tidak bisa dibaca balik walau isi database bocor.
CREATE TABLE loyalty_accounts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scans (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  serial_id   bigint REFERENCES serials (id),   -- NULL = kode palsu
  raw_code    text NOT NULL,
  device_id   text NOT NULL,
  lat         double precision,   -- dibulatkan 2 desimal (~1 km): cukup untuk radar,
  lng         double precision,   -- tidak cukup untuk melacak alamat rumah
  region_code text REFERENCES regions (code),
  pin_result  text NOT NULL CHECK (pin_result IN ('none', 'ok', 'wrong', 'locked')),
  -- Terisi bila scan ini sekaligus klaim poin. Saat toko offline, dari sinilah
  -- diketahui siapa yang mengklaim SETELAH jam jual.
  account_id  uuid REFERENCES loyalty_accounts (id),
  verdict     text NOT NULL,
  signals     text[] NOT NULL DEFAULT '{}',
  scanned_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scans_serial_idx ON scans (serial_id, scanned_at DESC);

CREATE TABLE anomalies (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type          text NOT NULL,
  severity      text NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  serial_id     bigint NOT NULL REFERENCES serials (id),
  location_id   bigint REFERENCES locations (id),  -- pihak yang terakhir menguasai unit
  details       jsonb NOT NULL DEFAULT '{}',
  occurrences   int NOT NULL DEFAULT 1,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now()
);
-- Satu serial + satu jenis anomali = satu tiket terbuka, bukan ratusan alert.
CREATE UNIQUE INDEX anomalies_one_open ON anomalies (serial_id, type) WHERE status = 'open';

-- ------------------------------------------------------ Poin loyalti (Kasus 2) --

CREATE TABLE point_ledger (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES loyalty_accounts (id),
  serial_id       bigint REFERENCES serials (id),      -- NULL untuk penukaran
  points          int NOT NULL CHECK (points <> 0),    -- positif = dapat, negatif = tukar
  status          text NOT NULL CHECK (status IN ('pending', 'active', 'rejected', 'expired')),
  -- 'sale' = penjualannya tercatat (POS/order). 'waiting_period' = kanal tanpa data.
  proof           text CHECK (proof IN ('sale', 'waiting_period')),
  available_at    timestamptz NOT NULL,                -- paling cepat boleh aktif
  rejected_reason text CHECK (rejected_reason IN ('CLAIM_BEFORE_SALE', 'FRAUD', 'RETURNED')),
  note            text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((points > 0) = (serial_id IS NOT NULL)),
  CHECK ((points > 0) = (proof IS NOT NULL)),
  CHECK (points > 0 OR status = 'active'),
  CHECK ((status = 'rejected') = (rejected_reason IS NOT NULL))
);
-- Satu unit hanya bisa menghasilkan poin satu kali, apa pun yang terjadi di kode aplikasi.
CREATE UNIQUE INDEX point_one_earn_per_serial ON point_ledger (serial_id)
  WHERE points > 0 AND status <> 'rejected';
CREATE INDEX point_ledger_account_idx ON point_ledger (account_id, id);
CREATE INDEX point_ledger_pending_idx ON point_ledger (available_at) WHERE status = 'pending';

-- ------------------------------------------------------- Stok & order (Pilar B) --

CREATE TABLE stock_levels (
  product_id     bigint NOT NULL REFERENCES products (id),
  location_id    bigint NOT NULL REFERENCES locations (id),
  on_hand        int NOT NULL DEFAULT 0,   -- semua unit fisik, termasuk dua kolom di bawah
  reserved       int NOT NULL DEFAULT 0,   -- sudah dijanjikan ke order
  quarantine     int NOT NULL DEFAULT 0,   -- rusak / ditahan QC / recall
  online_buffer  int NOT NULL DEFAULT 0 CHECK (online_buffer >= 0), -- disembunyikan dari kanal online
  min_stock      int NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
  lead_time_days int NOT NULL DEFAULT 7 CHECK (lead_time_days > 0),
  PRIMARY KEY (product_id, location_id),
  CONSTRAINT stock_non_negative CHECK (on_hand >= 0 AND reserved >= 0 AND quarantine >= 0),
  -- Jaring terakhir anti-overselling: ATP tidak mungkin negatif.
  CONSTRAINT stock_no_oversell  CHECK (reserved + quarantine <= on_hand)
);

CREATE TABLE stock_ledger (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id       bigint NOT NULL REFERENCES products (id),
  location_id      bigint NOT NULL REFERENCES locations (id),
  delta_on_hand    int NOT NULL DEFAULT 0,
  delta_reserved   int NOT NULL DEFAULT 0,
  delta_quarantine int NOT NULL DEFAULT 0,
  reason           text NOT NULL,
  ref_type         text NOT NULL,
  ref_id           text NOT NULL,
  occurred_at      timestamptz NOT NULL DEFAULT now(),
  recorded_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_ledger_sales_idx ON stock_ledger (product_id, location_id, occurred_at)
  WHERE reason IN ('POS_SALE', 'ORDER_FULFILLED', 'INFERRED_SALE');

CREATE TABLE orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel         text NOT NULL,
  customer_ref    text NOT NULL,
  status          order_status NOT NULL DEFAULT 'created',
  total_idr       bigint NOT NULL CHECK (total_idr > 0),
  hold_expires_at timestamptz NOT NULL,   -- batas waktu bayar selama status 'created'
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX orders_open_idx ON orders (status, created_at) WHERE status IN ('created', 'paid');

CREATE TABLE order_lines (
  order_id       uuid NOT NULL REFERENCES orders (id),
  product_id     bigint NOT NULL REFERENCES products (id),
  qty            int NOT NULL CHECK (qty > 0),
  unit_price_idr bigint NOT NULL CHECK (unit_price_idr > 0),
  PRIMARY KEY (order_id, product_id)
);

CREATE TABLE reservations (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders (id),
  product_id  bigint NOT NULL REFERENCES products (id),
  location_id bigint NOT NULL REFERENCES locations (id),
  qty         int NOT NULL CHECK (qty > 0),
  status      reservation_status NOT NULL DEFAULT 'held'
);
CREATE INDEX reservations_order_idx ON reservations (order_id);
CREATE INDEX reservations_active_idx ON reservations (product_id, location_id)
  WHERE status IN ('held', 'allocated');

CREATE TABLE order_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders (id),
  from_status order_status,
  to_status   order_status NOT NULL,
  note        text NOT NULL DEFAULT '',
  at          timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- --------------------------------------------------------- POS offline (Pilar C) --

CREATE TABLE pos_transactions (
  -- UUID dibuat di perangkat kasir SEBELUM dikirim. PRIMARY KEY inilah penjamin
  -- "diproses tepat satu kali", berapa pun kali perangkat mengirim ulang.
  client_txn_id uuid PRIMARY KEY,
  location_id   bigint NOT NULL REFERENCES locations (id),
  device_id     text NOT NULL,
  cashier_ref   text NOT NULL,
  payload_hash  text NOT NULL,
  total_idr     bigint NOT NULL CHECK (total_idr >= 0),
  occurred_at   timestamptz NOT NULL,                 -- jam perangkat, jangan dipercaya penuh
  received_at   timestamptz NOT NULL DEFAULT now(),
  result        jsonb                                 -- dikembalikan apa adanya saat retry
);

CREATE TABLE pos_transaction_items (
  client_txn_id  uuid NOT NULL REFERENCES pos_transactions (client_txn_id),
  line_no        int NOT NULL,
  barcode        text NOT NULL,
  serial_code    text NOT NULL,
  serial_id      bigint REFERENCES serials (id),
  unit_price_idr bigint NOT NULL CHECK (unit_price_idr >= 0),
  -- 'returned' = dulunya 'sold', lalu barangnya dikembalikan.
  outcome        text NOT NULL CHECK (outcome IN ('sold', 'already_sold', 'unknown_serial', 'not_received', 'returned')),
  PRIMARY KEY (client_txn_id, line_no)
);
-- Satu unit fisik hanya bisa memotong stok satu kali lewat POS, kecuali sudah diretur.
CREATE UNIQUE INDEX pos_items_serial_sold_once ON pos_transaction_items (serial_id) WHERE outcome = 'sold';

CREATE TABLE payments (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id      uuid REFERENCES orders (id),
  client_txn_id uuid REFERENCES pos_transactions (client_txn_id),
  method        text NOT NULL,
  provider_ref  text NOT NULL UNIQUE,    -- referensi QRIS/EDC/gateway: satu uang, satu baris
  amount_idr    bigint NOT NULL CHECK (amount_idr >= 0),
  status        text NOT NULL CHECK (status IN ('captured', 'refund_pending')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(order_id, client_txn_id) = 1)
);
CREATE UNIQUE INDEX payments_one_per_order ON payments (order_id) WHERE status = 'captured';
CREATE UNIQUE INDEX payments_one_per_pos   ON payments (client_txn_id);

-- ---------------------------------------------------------------------- Retur --

CREATE TABLE returns (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  serial_id     bigint NOT NULL REFERENCES serials (id),
  order_id      uuid REFERENCES orders (id),
  client_txn_id uuid REFERENCES pos_transactions (client_txn_id),
  location_id   bigint NOT NULL REFERENCES locations (id),
  condition     text NOT NULL CHECK (condition IN ('SEALED', 'OPENED', 'DAMAGED')),  -- menurut petugas
  disposition   text NOT NULL CHECK (disposition IN ('restocked', 'quarantined')),   -- keputusan sistem
  reason        text NOT NULL,
  refund_idr    bigint NOT NULL CHECK (refund_idr >= 0),
  returned_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(order_id, client_txn_id) = 1),
  CHECK (disposition = 'quarantined' OR condition = 'SEALED'),
  -- Satu penjualan hanya bisa di-refund sekali, walau unitnya kelak terjual dan diretur lagi.
  UNIQUE (serial_id, order_id),
  UNIQUE (serial_id, client_txn_id)
);
CREATE INDEX returns_order_idx ON returns (order_id) WHERE order_id IS NOT NULL;

-- ---------------------------------------------------- Atribusi iklan (Kasus 3) --

-- Lapis 1: jejak pasti untuk sebagian pembeli, dari klik iklan sampai unit yang dibuka.
CREATE TABLE ad_touchpoints (
  click_id    text PRIMARY KEY,
  campaign    text NOT NULL,
  creative    text NOT NULL,
  region_code text REFERENCES regions (code),
  clicked_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ad_touchpoints_campaign_idx ON ad_touchpoints (campaign);

CREATE TABLE voucher_claims (
  code                text PRIMARY KEY,
  click_id            text NOT NULL REFERENCES ad_touchpoints (click_id),
  phone_hash          text NOT NULL,
  -- Hanya wilayahnya yang disimpan; koordinat pengunjung halaman promo tidak pernah dicatat.
  region_code         text REFERENCES regions (code),
  nearest_location_id bigint REFERENCES locations (id),
  issued_at           timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  redeemed_at         timestamptz,
  serial_id           bigint UNIQUE REFERENCES serials (id),   -- satu unit hanya untuk satu voucher
  scan_id             bigint REFERENCES scans (id),
  UNIQUE (click_id, phone_hash),
  CHECK (expires_at > issued_at),
  CHECK (num_nonnulls(redeemed_at, serial_id, scan_id) IN (0, 3))
);
CREATE INDEX voucher_claims_redeemed_idx ON voucher_claims (redeemed_at) WHERE redeemed_at IS NOT NULL;

-- Lapis 2: sell-in resmi, pembanding untuk menghitung tingkat scan.
CREATE TABLE dc_orders_weekly (
  location_id bigint NOT NULL REFERENCES locations (id),
  week_start  date NOT NULL,
  units       int NOT NULL CHECK (units >= 0),
  PRIMARY KEY (location_id, week_start)
);

-- Lapis 3: eksperimen geografis. Pasangannya ditetapkan SEBELUM iklan tayang; memilih
-- pembanding setelah melihat hasil berarti memilih kesimpulannya.
CREATE TABLE ad_experiment_pairs (
  campaign         text NOT NULL,
  treatment_region text NOT NULL REFERENCES regions (code),
  control_region   text NOT NULL REFERENCES regions (code),
  PRIMARY KEY (campaign, treatment_region),
  UNIQUE (campaign, control_region),
  CHECK (treatment_region <> control_region)
);

CREATE TABLE ad_spend_daily (
  campaign    text NOT NULL,
  region_code text NOT NULL REFERENCES regions (code),
  day         date NOT NULL,
  spend_idr   bigint NOT NULL CHECK (spend_idr >= 0),
  PRIMARY KEY (campaign, region_code, day)
);

-- ------------------------------------------------------------------- Lintas alur --

-- Siapa boleh memanggil API. Key aslinya tidak pernah disimpan, hanya SHA-256-nya.
CREATE TABLE api_keys (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL,
  key_hash    text NOT NULL UNIQUE,
  role        text NOT NULL CHECK (role IN ('ADMIN', 'WAREHOUSE', 'STORE_DEVICE', 'CS', 'MARKETING')),
  location_id bigint REFERENCES locations (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz,
  -- Perangkat kasir selalu terikat ke satu toko, dan hanya perangkat kasir.
  CHECK ((role = 'STORE_DEVICE') = (location_id IS NOT NULL))
);

CREATE TABLE idempotency_keys (
  scope        text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

-- Antrean kerja manusia: konflik stok/uang yang tidak boleh diputuskan diam-diam.
CREATE TABLE reconciliation_cases (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type          text NOT NULL,
  severity      text NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  location_id   bigint REFERENCES locations (id),
  order_id      uuid REFERENCES orders (id),
  client_txn_id uuid,
  serial_code   text,
  details       jsonb NOT NULL DEFAULT '{}',
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz
);
CREATE INDEX reconciliation_open_idx ON reconciliation_cases (created_at) WHERE status = 'open';
-- Satu order yang kehilangan stok = satu tiket CS, walau tergeser berkali-kali.
CREATE UNIQUE INDEX reconciliation_one_stock_case ON reconciliation_cases (order_id)
  WHERE type = 'PAID_ORDER_WITHOUT_STOCK' AND status = 'open';

CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% bersifat append-only', TG_TABLE_NAME;
END $$;
CREATE TRIGGER serial_events_append_only BEFORE UPDATE OR DELETE ON serial_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER stock_ledger_append_only BEFORE UPDATE OR DELETE ON stock_ledger
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER returns_append_only BEFORE UPDATE OR DELETE ON returns
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE ON order_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Audit: harus selalu kosong. Membandingkan empat sumber yang seharusnya sama:
-- proyeksi stok, jumlah serial fisik, total ledger, dan total reservasi aktif.
CREATE VIEW stock_drift AS
SELECT s.product_id, s.location_id,
       s.on_hand, s.reserved, s.quarantine,
       u.units, u.quarantined_units, l.ledger_on_hand, l.ledger_reserved, l.ledger_quarantine, r.reserved_qty
FROM stock_levels s
CROSS JOIN LATERAL (
  SELECT count(*)::int AS units, (count(*) FILTER (WHERE quarantined))::int AS quarantined_units
  FROM serials x
  WHERE x.product_id = s.product_id AND x.current_location_id = s.location_id
    AND x.status IN ('in_warehouse', 'distributed')) u
CROSS JOIN LATERAL (
  SELECT coalesce(sum(delta_on_hand), 0)::int AS ledger_on_hand,
         coalesce(sum(delta_reserved), 0)::int AS ledger_reserved,
         coalesce(sum(delta_quarantine), 0)::int AS ledger_quarantine
  FROM stock_ledger x WHERE x.product_id = s.product_id AND x.location_id = s.location_id) l
CROSS JOIN LATERAL (
  SELECT coalesce(sum(qty), 0)::int AS reserved_qty
  FROM reservations x WHERE x.product_id = s.product_id AND x.location_id = s.location_id
    AND x.status IN ('held', 'allocated')) r
WHERE (s.on_hand, s.quarantine, s.on_hand, s.reserved, s.quarantine, s.reserved)
   IS DISTINCT FROM
      (u.units, u.quarantined_units, l.ledger_on_hand, l.ledger_reserved, l.ledger_quarantine, r.reserved_qty);

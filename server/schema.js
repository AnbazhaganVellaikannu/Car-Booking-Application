import { getMigrations } from 'better-auth/db/migration';
import { auth } from './auth.js';
import { pool } from './db.js';
import { VEHICLE_TYPES } from './lib/vehicleTypes.js';

// Demo city center (San Francisco) — mock drivers are seeded scattered around here.
const CITY_CENTER = { lat: 37.7749, lng: -122.4194 };

export async function ensureSchema() {
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS drivers (
      id               TEXT PRIMARY KEY,
      name             TEXT NOT NULL,
      photo_url        TEXT,
      rating           NUMERIC NOT NULL DEFAULT 4.8,
      vehicle_type     TEXT NOT NULL,
      vehicle_make     TEXT NOT NULL,
      vehicle_model    TEXT NOT NULL,
      vehicle_plate    TEXT NOT NULL,
      vehicle_color    TEXT NOT NULL,
      phone            TEXT NOT NULL,
      lat              DOUBLE PRECISION NOT NULL,
      lng              DOUBLE PRECISION NOT NULL,
      status           TEXT NOT NULL DEFAULT 'available'
    );

    CREATE TABLE IF NOT EXISTS favorites (
      id               TEXT PRIMARY KEY,
      user_id          TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      label            TEXT NOT NULL,
      address          TEXT NOT NULL,
      lat              DOUBLE PRECISION NOT NULL,
      lng              DOUBLE PRECISION NOT NULL,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS rides (
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      driver_id           TEXT REFERENCES drivers(id),
      vehicle_type        TEXT NOT NULL,
      pickup_address       TEXT NOT NULL,
      pickup_lat           DOUBLE PRECISION NOT NULL,
      pickup_lng           DOUBLE PRECISION NOT NULL,
      dropoff_address      TEXT NOT NULL,
      dropoff_lat          DOUBLE PRECISION NOT NULL,
      dropoff_lng          DOUBLE PRECISION NOT NULL,
      distance_km          NUMERIC NOT NULL,
      estimated_fare       NUMERIC NOT NULL,
      payment_method       TEXT NOT NULL DEFAULT 'cash',
      status               TEXT NOT NULL DEFAULT 'requested',
      rating               INTEGER,
      rating_comment       TEXT,
      requested_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      matched_at            TIMESTAMPTZ,
      completed_at          TIMESTAMPTZ,
      cancelled_at          TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_rides_user ON rides (user_id, requested_at DESC);
  `);

  await seedDriversIfEmpty();
}

async function seedDriversIfEmpty() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM drivers');
  if (rows[0].count > 0) return;

  const firstNames = ['Marcus', 'Elena', 'Daniel', 'Priya', 'Jordan', 'Wei', 'Sofia', 'Amir', 'Grace', 'Leo', 'Nina', 'Tobias'];
  const lastInitials = ['R.', 'K.', 'M.', 'S.', 'T.', 'B.', 'L.', 'D.'];
  const makesByType = {
    bike: [['Honda', 'Activa'], ['TVS', 'Jupiter']],
    economy: [['Toyota', 'Corolla'], ['Hyundai', 'Elantra'], ['Honda', 'Civic']],
    comfort: [['Toyota', 'Camry'], ['Volkswagen', 'Passat'], ['Skoda', 'Superb']],
    premium: [['BMW', '5 Series'], ['Mercedes-Benz', 'E-Class'], ['Audi', 'A6']],
  };
  const colors = ['Black', 'White', 'Silver', 'Grey', 'Blue'];

  const rows_ = [];
  let n = 0;
  for (const vt of VEHICLE_TYPES) {
    const count = vt.id === 'premium' ? 3 : 4;
    for (let i = 0; i < count; i++) {
      n += 1;
      const [make, model] = makesByType[vt.id][i % makesByType[vt.id].length];
      const angle = Math.random() * Math.PI * 2;
      const radiusKm = Math.random() * 3.5;
      const lat = CITY_CENTER.lat + (radiusKm / 111) * Math.cos(angle);
      const lng = CITY_CENTER.lng + (radiusKm / (111 * Math.cos((CITY_CENTER.lat * Math.PI) / 180))) * Math.sin(angle);
      rows_.push([
        `drv_${vt.id}_${i}`,
        `${firstNames[n % firstNames.length]} ${lastInitials[n % lastInitials.length]}`,
        null,
        (4.6 + Math.random() * 0.4).toFixed(2),
        vt.id,
        make,
        model,
        `${['AB', 'CD', 'EF', 'GH'][n % 4]}-${1000 + n}`,
        colors[n % colors.length],
        `+1555010${String(1000 + n).slice(-4)}`,
        lat,
        lng,
        'available',
      ]);
    }
  }

  const values = [];
  const params = [];
  rows_.forEach((r, i) => {
    const base = i * 13;
    values.push(
      `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13})`
    );
    params.push(...r);
  });

  await pool.query(
    `INSERT INTO drivers
      (id, name, photo_url, rating, vehicle_type, vehicle_make, vehicle_model, vehicle_plate, vehicle_color, phone, lat, lng, status)
     VALUES ${values.join(',')}`,
    params
  );
}

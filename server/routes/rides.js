import { Router } from 'express';
import { randomUUID } from 'crypto';
import { pool } from '../db.js';
import { requireAuth } from '../auth.js';
import { ah } from '../lib/asyncHandler.js';
import { getVehicleType } from '../lib/vehicleTypes.js';
import { routeDistanceKm, DRIVER_ARRIVING_SECONDS, tripDurationSeconds } from '../lib/geo.js';
import { rideProgress } from '../lib/rideStatus.js';

export const ridesRouter = Router();
ridesRouter.use(requireAuth);

function isFiniteNum(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function driverPosition(ride, driver) {
  // Interpolates the mock driver's marker between pickup/dropoff so the
  // live-tracking map has something to animate, purely cosmetic.
  const { phase, fraction } = rideProgress(ride);
  if (!driver) return null;
  if (phase === 'driver_assigned') {
    return {
      lat: driver.lat + (ride.pickup_lat - driver.lat) * fraction,
      lng: driver.lng + (ride.pickup_lng - driver.lng) * fraction,
    };
  }
  if (phase === 'in_progress' || phase === 'arrived' || phase === 'completed') {
    return {
      lat: ride.pickup_lat + (ride.dropoff_lat - ride.pickup_lat) * fraction,
      lng: ride.pickup_lng + (ride.dropoff_lng - ride.pickup_lng) * fraction,
    };
  }
  return { lat: driver.lat, lng: driver.lng };
}

function serializeRide(ride, driver) {
  const { phase, fraction } = rideProgress(ride);
  return {
    id: ride.id,
    status: ride.status,
    phase,
    progress: fraction,
    vehicleType: ride.vehicle_type,
    pickup: { address: ride.pickup_address, lat: ride.pickup_lat, lng: ride.pickup_lng },
    dropoff: { address: ride.dropoff_address, lat: ride.dropoff_lat, lng: ride.dropoff_lng },
    distanceKm: Number(ride.distance_km),
    estimatedFare: Number(ride.estimated_fare),
    paymentMethod: ride.payment_method,
    rating: ride.rating,
    ratingComment: ride.rating_comment,
    requestedAt: ride.requested_at,
    matchedAt: ride.matched_at,
    completedAt: ride.completed_at,
    cancelledAt: ride.cancelled_at,
    etaSeconds: ride.matched_at
      ? Math.max(0, Math.round(DRIVER_ARRIVING_SECONDS - (Date.now() - new Date(ride.matched_at).getTime()) / 1000))
      : null,
    tripSeconds: tripDurationSeconds(Number(ride.distance_km)),
    driver: driver
      ? {
          id: driver.id,
          name: driver.name,
          rating: Number(driver.rating),
          vehicleMake: driver.vehicle_make,
          vehicleModel: driver.vehicle_model,
          vehiclePlate: driver.vehicle_plate,
          vehicleColor: driver.vehicle_color,
          phone: driver.phone,
          position: driverPosition(ride, driver),
        }
      : null,
  };
}

async function fetchRideAndDriver(rideId, userId) {
  const { rows } = await pool.query(
    `SELECT r.*, d.id AS d_id, d.name AS d_name, d.rating AS d_rating, d.vehicle_make AS d_vehicle_make,
            d.vehicle_model AS d_vehicle_model, d.vehicle_plate AS d_vehicle_plate, d.vehicle_color AS d_vehicle_color,
            d.phone AS d_phone, d.lat AS d_lat, d.lng AS d_lng
     FROM rides r
     LEFT JOIN drivers d ON d.id = r.driver_id
     WHERE r.id = $1 AND r.user_id = $2`,
    [rideId, userId]
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const driver = row.d_id
    ? {
        id: row.d_id,
        name: row.d_name,
        rating: row.d_rating,
        vehicle_make: row.d_vehicle_make,
        vehicle_model: row.d_vehicle_model,
        vehicle_plate: row.d_vehicle_plate,
        vehicle_color: row.d_vehicle_color,
        phone: row.d_phone,
        lat: row.d_lat,
        lng: row.d_lng,
      }
    : null;
  return { ride: row, driver };
}

// Lazily finalizes a ride whose simulated trip has finished — no
// background worker needed, the transition just happens on next read.
async function finalizeIfArrived(ride) {
  const { phase } = rideProgress(ride);
  if (phase !== 'arrived' || ride.status !== 'matched') return ride;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE rides SET status = 'completed', completed_at = now()
       WHERE id = $1 AND status = 'matched' RETURNING *`,
      [ride.id]
    );
    if (rows.length > 0 && ride.driver_id) {
      await client.query(`UPDATE drivers SET status = 'available' WHERE id = $1`, [ride.driver_id]);
    }
    await client.query('COMMIT');
    return rows[0] || ride;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

ridesRouter.post('/', ah(async (req, res) => {
  const { vehicleType, pickup, dropoff, paymentMethod } = req.body || {};
  const vt = getVehicleType(vehicleType);
  if (!vt) return res.status(400).json({ error: 'Unknown vehicle type' });
  if (!pickup || !dropoff || !isFiniteNum(pickup.lat) || !isFiniteNum(pickup.lng) ||
      !isFiniteNum(dropoff.lat) || !isFiniteNum(dropoff.lng) || !pickup.address || !dropoff.address) {
    return res.status(400).json({ error: 'Valid pickup and dropoff locations are required' });
  }
  if (!['cash', 'card', 'wallet'].includes(paymentMethod)) {
    return res.status(400).json({ error: 'Invalid payment method' });
  }

  const distanceKm = routeDistanceKm(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
  const estimatedFare = Math.round(vt.baseFare + vt.perKmRate * distanceKm);
  const rideId = randomUUID();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // FOR UPDATE SKIP LOCKED: two concurrent ride requests for the same
    // vehicle type will never be handed the same driver, and neither
    // request blocks waiting on the other — it just grabs the next free row.
    const { rows: candidates } = await client.query(
      `SELECT id, name, rating, vehicle_make, vehicle_model, vehicle_plate, vehicle_color, phone, lat, lng
       FROM drivers WHERE vehicle_type = $1 AND status = 'available'
       ORDER BY random() LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [vehicleType]
    );

    if (candidates.length === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No drivers available for that vehicle type right now. Please try again shortly.' });
    }

    const driver = candidates[0];
    await client.query(`UPDATE drivers SET status = 'on_trip' WHERE id = $1`, [driver.id]);

    const { rows: rideRows } = await client.query(
      `INSERT INTO rides
        (id, user_id, driver_id, vehicle_type, pickup_address, pickup_lat, pickup_lng,
         dropoff_address, dropoff_lat, dropoff_lng, distance_km, estimated_fare, payment_method,
         status, matched_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'matched', now())
       RETURNING *`,
      [
        rideId, req.user.id, driver.id, vehicleType,
        pickup.address, pickup.lat, pickup.lng,
        dropoff.address, dropoff.lat, dropoff.lng,
        distanceKm, estimatedFare, paymentMethod,
      ]
    );

    await client.query('COMMIT');
    res.status(201).json(serializeRide(rideRows[0], driver));
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

ridesRouter.get('/', ah(async (req, res) => {
  const filter = req.query.status;
  let where = 'WHERE r.user_id = $1';
  if (filter === 'upcoming') where += ` AND r.status = 'matched'`;
  else if (filter === 'completed') where += ` AND r.status = 'completed'`;
  else if (filter === 'cancelled') where += ` AND r.status = 'cancelled'`;

  const { rows } = await pool.query(
    `SELECT r.*, d.id AS d_id, d.name AS d_name, d.rating AS d_rating, d.vehicle_make AS d_vehicle_make,
            d.vehicle_model AS d_vehicle_model, d.vehicle_plate AS d_vehicle_plate, d.vehicle_color AS d_vehicle_color,
            d.phone AS d_phone, d.lat AS d_lat, d.lng AS d_lng
     FROM rides r LEFT JOIN drivers d ON d.id = r.driver_id
     ${where} ORDER BY r.requested_at DESC LIMIT 100`,
    [req.user.id]
  );
  res.json(
    rows.map((row) => {
      const driver = row.d_id
        ? { id: row.d_id, name: row.d_name, rating: row.d_rating, vehicle_make: row.d_vehicle_make,
            vehicle_model: row.d_vehicle_model, vehicle_plate: row.d_vehicle_plate,
            vehicle_color: row.d_vehicle_color, phone: row.d_phone, lat: row.d_lat, lng: row.d_lng }
        : null;
      return serializeRide(row, driver);
    })
  );
}));

ridesRouter.get('/:id', ah(async (req, res) => {
  const found = await fetchRideAndDriver(req.params.id, req.user.id);
  if (!found) return res.status(404).json({ error: 'Ride not found' });
  const ride = await finalizeIfArrived(found.ride);
  res.json(serializeRide(ride, found.driver));
}));

ridesRouter.post('/:id/cancel', ah(async (req, res) => {
  const found = await fetchRideAndDriver(req.params.id, req.user.id);
  if (!found) return res.status(404).json({ error: 'Ride not found' });
  if (!['requested', 'matched'].includes(found.ride.status)) {
    return res.status(409).json({ error: 'This ride can no longer be cancelled' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE rides SET status = 'cancelled', cancelled_at = now()
       WHERE id = $1 AND status IN ('requested','matched') RETURNING *`,
      [req.params.id]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This ride can no longer be cancelled' });
    }
    if (found.ride.driver_id) {
      await client.query(`UPDATE drivers SET status = 'available' WHERE id = $1`, [found.ride.driver_id]);
    }
    await client.query('COMMIT');
    res.json(serializeRide(rows[0], found.driver));
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

ridesRouter.post('/:id/rate', ah(async (req, res) => {
  const { rating, comment } = req.body || {};
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: 'Rating must be an integer from 1 to 5' });
  }
  const found = await fetchRideAndDriver(req.params.id, req.user.id);
  if (!found) return res.status(404).json({ error: 'Ride not found' });
  if (found.ride.status !== 'completed') {
    return res.status(409).json({ error: 'Only completed rides can be rated' });
  }

  const { rows } = await pool.query(
    `UPDATE rides SET rating = $1, rating_comment = $2 WHERE id = $3 RETURNING *`,
    [rating, comment || null, req.params.id]
  );
  res.json(serializeRide(rows[0], found.driver));
}));

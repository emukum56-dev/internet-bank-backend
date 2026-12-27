const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const app = express();
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('render.com')
    ? { rejectUnauthorized: false }
    : false
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet (
      id INTEGER PRIMARY KEY,
      normal_mb INTEGER NOT NULL,
      bank_mb INTEGER NOT NULL
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      amount_mb INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`
    INSERT INTO wallet (id, normal_mb, bank_mb)
    VALUES (1, 5000, 0)
    ON CONFLICT (id) DO NOTHING;
  `);
}

// Serve the wallet page itself
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Read current balance + full history
app.get('/api/wallet', async (req, res) => {
  try {
    const walletResult = await pool.query('SELECT normal_mb, bank_mb FROM wallet WHERE id = 1');
    const txResult = await pool.query(
      'SELECT amount_mb, created_at FROM transactions ORDER BY created_at ASC'
    );
    res.json({
      normalMb: walletResult.rows[0].normal_mb,
      bankMb: walletResult.rows[0].bank_mb,
      history: txResult.rows.map((r) => ({
        amountMb: r.amount_mb,
        time: r.created_at
      }))
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load wallet.' });
  }
});

// Bank a real deposit, recorded server-side with a transaction lock
// so two requests can never both succeed against the same balance.
app.post('/api/deposit', async (req, res) => {
  const amountMb = Number(req.body.amountMb);
  if (!Number.isFinite(amountMb) || amountMb <= 0) {
    return res.status(400).json({ error: 'Invalid deposit amount.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      'SELECT normal_mb, bank_mb FROM wallet WHERE id = 1 FOR UPDATE'
    );
    const normalMb = current.rows[0].normal_mb;
    const bankMb = current.rows[0].bank_mb;

    if (amountMb > normalMb) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Not enough normal data to bank that amount.' });
    }

    const newNormal = normalMb - amountMb;
    const newBank = bankMb + amountMb;

    await client.query('UPDATE wallet SET normal_mb = $1, bank_mb = $2 WHERE id = 1', [
      newNormal,
      newBank
    ]);
    await client.query('INSERT INTO transactions (amount_mb) VALUES ($1)', [amountMb]);
    await client.query('COMMIT');

    res.json({ normalMb: newNormal, bankMb: newBank });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Deposit failed.' });
  } finally {
    client.release();
  }
});

// Reset the demo back to defaults
app.post('/api/reset', async (req, res) => {
  try {
    await pool.query('UPDATE wallet SET normal_mb = 5000, bank_mb = 0 WHERE id = 1');
    await pool.query('DELETE FROM transactions');
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Reset failed.' });
  }
});

const PORT = process.env.PORT || 3000;
initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`Internet Bank backend running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to initialize database', err);
    process.exit(1);
  });

-- Battery history for the chart and the forecast, and the phones that asked
-- for battery alerts. Additive only.

-- One row when the level or the power state changes, or every ten minutes.
CREATE TABLE battery_log (
  t     INTEGER PRIMARY KEY,   -- ms since 1970
  pct   INTEGER NOT NULL,
  mv    INTEGER,
  state TEXT NOT NULL          -- 'battery' | 'charging' | 'full' | 'usb'
);

-- Apple push tokens. sandbox = 1 for a build installed from Xcode.
CREATE TABLE push_devices (
  token      TEXT PRIMARY KEY,
  sandbox    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

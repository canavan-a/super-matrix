-- +goose Up
-- A public bridge can carry a block of ports: listen_port .. listen_port +
-- port_count - 1 on the server, each leading to the same offset from
-- target_port (call audio, say, one port per call).
ALTER TABLE bridges ADD COLUMN port_count INTEGER NOT NULL DEFAULT 1;

-- +goose Down
ALTER TABLE bridges DROP COLUMN port_count;

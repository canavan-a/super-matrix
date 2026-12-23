-- +goose Up
-- A public TCP bridge with a DNS name can have the server terminate TLS on
-- its port, with a Let's Encrypt certificate for that name; the target then
-- gets the plain bytes.
ALTER TABLE bridges ADD COLUMN tls INTEGER NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE bridges DROP COLUMN tls;

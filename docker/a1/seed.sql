-- 1,000 rows with values derivable from the id, so every response has an
-- exact expected body.
CREATE TABLE items (id int PRIMARY KEY, name text NOT NULL);
INSERT INTO items SELECT i, 'item-' || i FROM generate_series(1, 1000) AS i;

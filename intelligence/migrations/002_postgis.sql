CREATE EXTENSION IF NOT EXISTS postgis;
CREATE INDEX IF NOT EXISTS locality_geography ON locality USING GIST ((ST_SetSRID(ST_MakePoint(lon, lat), 4326)::geography));
CREATE INDEX IF NOT EXISTS station_geography ON station USING GIST ((ST_SetSRID(ST_MakePoint(lon, lat), 4326)::geography));

-- Local development roles only. In production infra/server/scripts/deploy.sh creates them (dist/db/bootstrap-cli.js).
CREATE ROLE barakah_app      LOGIN PASSWORD 'app_dev'      NOSUPERUSER NOBYPASSRLS;
CREATE ROLE barakah_platform LOGIN PASSWORD 'platform_dev' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE barakah_worker LOGIN PASSWORD 'worker_dev' NOSUPERUSER NOBYPASSRLS;

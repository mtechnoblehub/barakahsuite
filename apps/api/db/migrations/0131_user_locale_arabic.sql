-- 0131_user_locale_arabic.sql
-- Arabic joins English and Hausa as a language a person can choose (site, app and partner portal). Kept in step with
-- LOCALES in packages/contracts/src/locale.ts.

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_locale_check;
ALTER TABLE users ADD CONSTRAINT users_locale_check
  CHECK (locale IS NULL OR locale IN ('en', 'ha', 'ar'));

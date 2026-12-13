DELETE FROM settings WHERE key IN ('apikey_fred', 'apikey_bea');
--> statement-breakpoint
DELETE FROM provider_status WHERE provider = 'fredapi';

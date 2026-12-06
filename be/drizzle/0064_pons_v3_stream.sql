ALTER TABLE "envio_sync_cursors" DROP CONSTRAINT "envio_sync_cursors_valid_stream";--> statement-breakpoint
ALTER TABLE "unresolved_events" DROP CONSTRAINT "unresolved_events_valid_stream";--> statement-breakpoint
ALTER TABLE "envio_sync_cursors" ADD CONSTRAINT "envio_sync_cursors_valid_stream" CHECK ("envio_sync_cursors"."stream" IN
    ('v1-launch', 'v1-swap', 'v2-launch', 'v2-curve', 'v2-buyback', 'v2-lifecycle', 'v3-launch', 'v4-initialize', 'v4-swap'));--> statement-breakpoint
ALTER TABLE "unresolved_events" ADD CONSTRAINT "unresolved_events_valid_stream" CHECK ("unresolved_events"."stream" IN
    ('v1-launch', 'v1-swap', 'v2-launch', 'v2-curve', 'v2-buyback', 'v2-lifecycle', 'v3-launch', 'v4-initialize', 'v4-swap'));
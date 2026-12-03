-- A notification is delivered by PostgreSQL only when its enclosing transaction commits.
-- The payload is an opaque booking ID. The receiving process must re-read and authorize it.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION notify_customer_booking_detail_change()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('getprio_customer_booking_detail_v1',
    CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END::text);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS notify_customer_booking_detail_change ON bookings;
CREATE TRIGGER notify_customer_booking_detail_change
AFTER INSERT OR UPDATE OR DELETE ON bookings
FOR EACH ROW EXECUTE FUNCTION notify_customer_booking_detail_change();

-- A checked-in booking reads its linked ticket status from the ticket row.
CREATE OR REPLACE FUNCTION notify_customer_booking_linked_ticket_change()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE linked_booking_id bigint;
BEGIN
  FOR linked_booking_id IN
    SELECT id FROM bookings WHERE queue_ticket_id = NEW.id
  LOOP
    PERFORM pg_notify('getprio_customer_booking_detail_v1', linked_booking_id::text);
  END LOOP;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS notify_customer_booking_linked_ticket_change ON tickets;
CREATE TRIGGER notify_customer_booking_linked_ticket_change
AFTER UPDATE OF status ON tickets
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION notify_customer_booking_linked_ticket_change();

COMMIT;

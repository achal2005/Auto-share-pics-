-- ============================================================================
-- AutoSharePics: database schema
-- ============================================================================
-- Runs by itself the first time the database starts. Safe to run again, which is
-- how an existing database gets new tables, functions and views:
--
--   docker compose exec -T app-postgres sh -c \
--     'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < db/init/001_schema.sql
--
--   friends_contacts   who gets photos, and whether they agreed
--   hangout_sessions   photos grouped by a 6-hour gap
--   media_files        every photo and video
--   delivery_logs      every WhatsApp send
--   phone_uploads      photos already received from the phone
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ----------------------------------------------------------------------------
-- Friends
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS friends_contacts (
    id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    subject_name         VARCHAR(100) NOT NULL UNIQUE,   -- same name as in CompreFace, in lower case
    display_name         VARCHAR(100) NOT NULL,
    phone_number         VARCHAR(20)  NOT NULL,          -- with country code: 919876543210
    whatsapp_jid         VARCHAR(50),                    -- filled in by the trigger below
    send_preference      VARCHAR(20)  DEFAULT 'both',
    is_active            BOOLEAN      DEFAULT true,
    consent_given        BOOLEAN      DEFAULT false,     -- agreed to face recognition; nothing is sent without it
    consent_date         TIMESTAMPTZ,
    notes                TEXT,
    created_at           TIMESTAMPTZ  DEFAULT NOW(),
    updated_at           TIMESTAMPTZ  DEFAULT NOW(),
    deleted_at           TIMESTAMPTZ,
    erasure_requested_at TIMESTAMPTZ,
    data_retention_days  INTEGER      DEFAULT 365,
    CONSTRAINT friends_contacts_send_preference_check CHECK (send_preference IN ('dm_only', 'group_only', 'both', 'none')),
    CONSTRAINT friends_contacts_phone_format_check CHECK (phone_number ~ '^\+?[0-9]{8,20}$'),
    CONSTRAINT friends_contacts_subject_lowercase_check CHECK (subject_name = lower(subject_name))
);

CREATE INDEX IF NOT EXISTS idx_friends_active ON friends_contacts (is_active, consent_given) WHERE deleted_at IS NULL;

CREATE OR REPLACE FUNCTION set_whatsapp_jid()
RETURNS TRIGGER AS $$
BEGIN
    -- Strip any non-numeric characters and append WhatsApp suffix
    NEW.whatsapp_jid := regexp_replace(NEW.phone_number, '[^0-9]', '', 'g') || '@s.whatsapp.net';
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_set_whatsapp_jid
    BEFORE INSERT OR UPDATE OF phone_number ON friends_contacts
    FOR EACH ROW
    EXECUTE FUNCTION set_whatsapp_jid();

-- ----------------------------------------------------------------------------
-- Sessions: a new one starts after a gap of 6+ hours between photos
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hangout_sessions (
    id                   UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    session_name         VARCHAR(200),
    started_at           TIMESTAMPTZ  NOT NULL,          -- earliest photo
    ended_at             TIMESTAMPTZ,                    -- latest photo
    media_count          INTEGER      DEFAULT 0,
    friends_present      TEXT[],
    is_delivered         BOOLEAN      DEFAULT false,     -- never set: read it from v_session_summary
    delivery_date        TIMESTAMPTZ,
    location_label       VARCHAR(200),
    metadata             JSONB        DEFAULT '{}',
    created_at           TIMESTAMPTZ  DEFAULT NOW(),
    updated_at           TIMESTAMPTZ  DEFAULT NOW(),
    deleted_at           TIMESTAMPTZ,
    session_window_hours INTEGER      DEFAULT 6,
    local_tz             TEXT         DEFAULT 'Asia/Kolkata',
    CONSTRAINT hangout_sessions_time_order_check CHECK (ended_at IS NULL OR ended_at >= started_at)
);

CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON hangout_sessions (started_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_is_delivered ON hangout_sessions (is_delivered);
CREATE INDEX IF NOT EXISTS idx_sessions_active ON hangout_sessions (started_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_ended_at ON hangout_sessions (ended_at DESC NULLS LAST) WHERE deleted_at IS NULL;

-- ----------------------------------------------------------------------------
-- Photos and videos: pending -> processing -> processed -> delivered
--                    (or skipped, failed, erased)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS media_files (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    gdrive_file_id      VARCHAR(200) NOT NULL UNIQUE,    -- stops the same file coming in twice
    original_filename   VARCHAR(500) NOT NULL,
    mime_type           VARCHAR(100),
    file_size_bytes     BIGINT,
    local_path          VARCHAR(500),                    -- in the media_cache volume
    processed_path      VARCHAR(500),
    taken_at            TIMESTAMPTZ,                     -- from EXIF, else Drive's modified time
    camera_model        VARCHAR(100),
    gps_latitude        DOUBLE PRECISION,
    gps_longitude       DOUBLE PRECISION,
    faces_detected      INTEGER      DEFAULT 0,
    faces_recognized    JSONB        DEFAULT '[]',       -- [{subject, similarity, box, keyframeIndex}, ...]
    friends_identified  TEXT[]       DEFAULT '{}',       -- subject_names
    session_id          UUID REFERENCES hangout_sessions(id) ON DELETE SET NULL,
    status              VARCHAR(20)  DEFAULT 'pending',
    process_attempts    INTEGER      DEFAULT 0,
    last_error          TEXT,
    is_video            BOOLEAN      DEFAULT false,
    video_keyframes     INTEGER,
    idempotency_key     VARCHAR(100) UNIQUE DEFAULT uuid_generate_v4(),
    ingested_at         TIMESTAMPTZ  DEFAULT NOW(),
    processed_at        TIMESTAMPTZ,
    delivered_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ  DEFAULT NOW(),
    updated_at          TIMESTAMPTZ  DEFAULT NOW(),
    CONSTRAINT media_files_status_check CHECK (status IN ('pending', 'processing', 'processed', 'delivered', 'failed', 'skipped', 'erased')),
    CONSTRAINT media_files_size_positive_check CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0)
);

CREATE INDEX IF NOT EXISTS idx_media_status ON media_files (status);
CREATE INDEX IF NOT EXISTS idx_media_session ON media_files (session_id);
CREATE INDEX IF NOT EXISTS idx_media_taken_at ON media_files (taken_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_gdrive_id ON media_files (gdrive_file_id);
CREATE INDEX IF NOT EXISTS idx_media_friends ON media_files USING GIN (friends_identified);
CREATE INDEX IF NOT EXISTS idx_media_pending ON media_files (ingested_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_media_processed_undelivered ON media_files (taken_at) WHERE status = 'processed';
CREATE INDEX IF NOT EXISTS idx_media_faces_recognized_gin ON media_files USING GIN (faces_recognized jsonb_path_ops);

CREATE OR REPLACE FUNCTION update_session_friends()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.session_id IS NOT NULL AND NEW.friends_identified IS NOT NULL THEN
        UPDATE hangout_sessions
        SET friends_present = ARRAY(
            SELECT DISTINCT unnest(COALESCE(friends_present, '{}'::text[]) || NEW.friends_identified)
        )
        WHERE id = NEW.session_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER trg_update_session_friends
    AFTER INSERT OR UPDATE OF friends_identified, session_id ON media_files
    FOR EACH ROW
    EXECUTE FUNCTION update_session_friends();

-- ----------------------------------------------------------------------------
-- WhatsApp sends
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS delivery_logs (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    media_file_id   UUID NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
    session_id      UUID REFERENCES hangout_sessions(id) ON DELETE SET NULL,
    recipient_type  VARCHAR(10)  NOT NULL,
    recipient_jid   VARCHAR(50)  NOT NULL,
    recipient_name  VARCHAR(100),
    sent_as         VARCHAR(20)  NOT NULL,               -- 'document' (photos) or 'media' (videos)
    status          VARCHAR(20)  DEFAULT 'pending',      -- 'pending' = claimed, may or may not have gone out
    whatsapp_msg_id VARCHAR(100),
    error_message   TEXT,
    retry_count     INTEGER      DEFAULT 0,
    sent_at         TIMESTAMPTZ,
    delivered_at    TIMESTAMPTZ,
    read_at         TIMESTAMPTZ,
    created_at      TIMESTAMPTZ  DEFAULT NOW(),
    idempotency_key VARCHAR(200),                        -- media id + recipient
    CONSTRAINT delivery_logs_status_check CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'failed', 'cancelled', 'retrying')),
    CONSTRAINT delivery_logs_recipient_type_check CHECK (recipient_type IN ('group', 'dm')),
    CONSTRAINT delivery_logs_sent_as_check CHECK (sent_as IN ('document', 'media', 'image'))
);

CREATE INDEX IF NOT EXISTS idx_delivery_media ON delivery_logs (media_file_id);
CREATE INDEX IF NOT EXISTS idx_delivery_session ON delivery_logs (session_id);
CREATE INDEX IF NOT EXISTS idx_delivery_status ON delivery_logs (status);
CREATE INDEX IF NOT EXISTS idx_delivery_recent ON delivery_logs (created_at DESC);
-- These two are what stop a friend getting the same photo twice. The first only
-- covers sends that worked, so a failed one can be tried again.
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_dedup_success ON delivery_logs (media_file_id, recipient_jid)
    WHERE status IN ('sent', 'delivered', 'read');
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_idempotency ON delivery_logs (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- ----------------------------------------------------------------------------
-- Photos received from the phone. The shortcut re-sends the whole album each
-- time, and a second copy in Drive would reach friends twice. To let a photo in
-- again, delete its row.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS phone_uploads (
    key             TEXT PRIMARY KEY,                    -- file name | capture time (or size)
    gdrive_file_id  VARCHAR(200),                        -- NULL while uploading
    claimed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- Views
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW v_ready_to_deliver AS
SELECT
    m.id                                        AS media_id,
    m.original_filename,
    m.local_path,
    m.processed_path,
    m.is_video,
    m.friends_identified,
    m.faces_recognized,
    m.session_id,
    m.taken_at,
    s.session_name,
    COALESCE(array_length(m.friends_identified, 1), 0) AS friend_count
FROM media_files m
LEFT JOIN hangout_sessions s
    ON s.id = m.session_id AND s.deleted_at IS NULL
WHERE m.status = 'processed'
  AND NOT EXISTS (
      SELECT 1 FROM delivery_logs d
      WHERE d.media_file_id = m.id
        AND d.status IN ('sent', 'delivered', 'read')
  )
ORDER BY m.taken_at ASC NULLS LAST;

-- is_delivered is worked out from the photos.
CREATE OR REPLACE VIEW v_session_summary AS
SELECT
    s.id,
    s.session_name,
    s.started_at,
    s.ended_at,
    s.media_count,
    s.friends_present,
    (COUNT(*) FILTER (WHERE m.status = 'delivered') > 0
     AND COUNT(*) FILTER (WHERE m.status IN ('pending', 'processing', 'processed')) = 0) AS is_delivered,
    COUNT(m.id)                                  AS actual_media_count,
    COUNT(*) FILTER (WHERE m.is_video)           AS video_count,
    COUNT(*) FILTER (WHERE NOT m.is_video)       AS photo_count,
    COUNT(*) FILTER (WHERE m.status = 'failed')  AS failed_count
FROM hangout_sessions s
LEFT JOIN media_files m ON m.session_id = s.id
WHERE s.deleted_at IS NULL
GROUP BY s.id;

-- ----------------------------------------------------------------------------
-- Functions
-- ----------------------------------------------------------------------------
-- Puts a photo in the session it belongs to, or starts one. The lock stops two
-- photos arriving together from starting two sessions. Photos can arrive out of
-- order, so the window reaches both ways.
CREATE OR REPLACE FUNCTION attach_to_session(
    p_media_id      UUID,
    p_taken_at      TIMESTAMPTZ,
    p_window_hours  INTEGER DEFAULT 6,
    p_friends       TEXT[]  DEFAULT '{}'
) RETURNS UUID AS $$
DECLARE
    v_session_id UUID;
    v_window     INTERVAL := make_interval(hours => p_window_hours);
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('attach_to_session'));

    SELECT id INTO v_session_id
    FROM hangout_sessions
    WHERE deleted_at IS NULL
      AND p_taken_at BETWEEN started_at - v_window AND COALESCE(ended_at, started_at) + v_window
    ORDER BY started_at DESC
    LIMIT 1;

    IF v_session_id IS NULL THEN
        INSERT INTO hangout_sessions (started_at, ended_at, friends_present, session_window_hours)
        VALUES (p_taken_at, p_taken_at, p_friends, p_window_hours)
        RETURNING id INTO v_session_id;
    ELSE
        UPDATE hangout_sessions
        SET started_at = LEAST(started_at, p_taken_at),
            ended_at = GREATEST(COALESCE(ended_at, started_at), p_taken_at),
            friends_present = ARRAY(SELECT DISTINCT unnest(COALESCE(friends_present, '{}') || p_friends)),
            updated_at = NOW()
        WHERE id = v_session_id;
    END IF;

    UPDATE media_files SET session_id = v_session_id, updated_at = NOW() WHERE id = p_media_id;

    UPDATE hangout_sessions
    SET media_count = (SELECT COUNT(*) FROM media_files WHERE session_id = v_session_id)
    WHERE id = v_session_id;

    RETURN v_session_id;
END;
$$ LANGUAGE plpgsql;

-- Removes a friend's data: SELECT * FROM erase_friend('alice');
-- Their faces in CompreFace are deleted separately (docs/OPERATIONS.md).
CREATE OR REPLACE FUNCTION erase_friend(p_subject_name TEXT)
RETURNS TABLE(media_files_marked INTEGER, delivery_logs_marked INTEGER) AS $$
DECLARE
    v_friend friends_contacts%ROWTYPE;
BEGIN
    SELECT * INTO v_friend FROM friends_contacts WHERE subject_name = lower(p_subject_name);
    IF NOT FOUND THEN
        RAISE EXCEPTION 'No friend named %', lower(p_subject_name);
    END IF;

    -- The JID contains the phone number, and so does the idempotency key.
    UPDATE delivery_logs
    SET recipient_jid = 'erased:' || v_friend.id,
        recipient_name = '[erased]',
        idempotency_key = NULL,
        error_message = NULL
    WHERE recipient_jid = v_friend.whatsapp_jid;
    GET DIAGNOSTICS delivery_logs_marked = ROW_COUNT;

    -- Strip identifiable face data; keep media files for owner history.
    UPDATE media_files
    SET friends_identified = array_remove(friends_identified, v_friend.subject_name::text),
        faces_recognized = '[]'::jsonb,
        updated_at = NOW()
    WHERE v_friend.subject_name = ANY(friends_identified);
    GET DIAGNOSTICS media_files_marked = ROW_COUNT;

    UPDATE hangout_sessions
    SET friends_present = array_remove(friends_present, v_friend.subject_name::text)
    WHERE v_friend.subject_name = ANY(friends_present);

    UPDATE friends_contacts
    SET is_active = false, consent_given = false,
        deleted_at = NOW(), erasure_requested_at = NOW(),
        display_name = '[erased]', notes = NULL,
        phone_number = '00000000'
    WHERE id = v_friend.id;
    -- Separate statement: the phone trigger rewrites the JID in the one above.
    UPDATE friends_contacts SET whatsapp_jid = NULL WHERE id = v_friend.id;

    RETURN NEXT;
END;
$$ LANGUAGE plpgsql;

-- Clears face data and file paths older than a year: SELECT * FROM sweep_retention();
CREATE OR REPLACE FUNCTION sweep_retention()
RETURNS TABLE(media_purged INTEGER, sessions_purged INTEGER) AS $$
BEGIN
    UPDATE media_files
    SET status = 'erased', local_path = NULL, processed_path = NULL,
        faces_recognized = '[]'::jsonb, friends_identified = '{}'
    WHERE ingested_at < NOW() - INTERVAL '365 days' AND status <> 'erased';
    GET DIAGNOSTICS media_purged = ROW_COUNT;

    UPDATE hangout_sessions
    SET deleted_at = NOW()
    WHERE deleted_at IS NULL AND COALESCE(ended_at, started_at) < NOW() - INTERVAL '365 days';
    GET DIAGNOSTICS sessions_purged = ROW_COUNT;

    RETURN NEXT;
END;
$$ LANGUAGE plpgsql;

COMMIT;

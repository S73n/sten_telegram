# Telegram Clone Database Structure

## 1) Core Features To Implement

- Account registration, login, logout
- User profile management (name, bio, avatar)
- One-to-one chats
- Group chats (create, update, delete, members, roles)
- Text messages
- Media messages (image/file attachments)
- Message status (sent, delivered, seen)
- Calling (offer/answer signaling metadata, call lifecycle)
- AI bot chat (bot user + AI response records)

## 1.1) Feature Descriptions (Assignment Text)

This Telegram clone implements the core communication flow of a modern messaging app:

- **User accounts and authentication**  
  Users can create an account, log in, and keep a personal profile with display name and avatar.

- **Direct messaging (1-to-1 chats)**  
  Any two users can exchange real-time text messages in a private chat.

- **Group chats**  
  Users can create groups, add members, update group profile (name/photo), and remove groups.

- **Media sharing**  
  Users can send image attachments inside chats, alongside normal text messages.

- **Message state and history**  
  Messages are stored with timestamps, sender information, and delivery/read status support.

- **Audio/video call flow**  
  Calls are supported with signaling data (offer/answer and ICE candidates) and lifecycle status (ringing, connected, ended).

- **AI chatbot integration**  
  A bot contact can respond to user prompts using an AI model (with fallback behavior when quota is unavailable).

- **Sidebar and chat UX**  
  Chat list includes avatar, last message preview, timestamp, and unread indicator, with auto-scroll to latest messages in conversation view.

## 2) SQL Schema (Tables, Columns, Types, Foreign Keys)

```sql
-- PostgreSQL schema for a Telegram clone

-- Optional helper type for chat kind
CREATE TYPE chat_type AS ENUM ('direct', 'group', 'bot');
CREATE TYPE member_role AS ENUM ('owner', 'admin', 'member');
CREATE TYPE message_status AS ENUM ('sent', 'delivered', 'seen');
CREATE TYPE call_status AS ENUM ('ringing', 'connected', 'ended', 'missed', 'rejected');
CREATE TYPE call_type AS ENUM ('audio', 'video');

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name VARCHAR(120) NOT NULL,
  username VARCHAR(64) UNIQUE,
  bio TEXT,
  avatar_url TEXT,
  is_bot BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE chats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type chat_type NOT NULL,
  title VARCHAR(150),                         -- group title or bot chat label
  photo_url TEXT,                             -- group photo
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE chat_members (
  chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role member_role NOT NULL DEFAULT 'member',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_read_message_id UUID,                  -- FK added later after messages table creation
  is_muted BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT,
  status message_status NOT NULL DEFAULT 'sent',
  reply_to_message_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  edited_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE chat_members
ADD CONSTRAINT fk_chat_members_last_read_message
FOREIGN KEY (last_read_message_id) REFERENCES messages(id) ON DELETE SET NULL;

CREATE TABLE message_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  file_url TEXT NOT NULL,
  file_type VARCHAR(60) NOT NULL,             -- image/jpeg, video/mp4, etc.
  file_name VARCHAR(255),
  file_size_bytes BIGINT,
  width INT,
  height INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE calls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  caller_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  callee_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type call_type NOT NULL,
  status call_status NOT NULL DEFAULT 'ringing',
  offer_sdp JSONB,                            -- signaling offer
  answer_sdp JSONB,                           -- signaling answer
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

CREATE TABLE call_ice_candidates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id UUID NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  candidate JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE ai_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,  -- user prompt message
  bot_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,    -- bot account in users
  model_name VARCHAR(120) NOT NULL,                                    -- e.g. gemini-2.5-flash
  response_text TEXT NOT NULL,
  tokens_in INT,
  tokens_out INT,
  latency_ms INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Helpful indexes
CREATE INDEX idx_chat_members_user_id ON chat_members(user_id);
CREATE INDEX idx_messages_chat_id_created_at ON messages(chat_id, created_at DESC);
CREATE INDEX idx_messages_sender_id ON messages(sender_id);
CREATE INDEX idx_calls_chat_id_started_at ON calls(chat_id, started_at DESC);
CREATE INDEX idx_calls_caller_id ON calls(caller_id);
CREATE INDEX idx_calls_callee_id ON calls(callee_id);
```

## 3) Relationships (Foreign Keys Summary)

- `chats.created_by -> users.id`
- `chat_members.chat_id -> chats.id`
- `chat_members.user_id -> users.id`
- `chat_members.last_read_message_id -> messages.id`
- `messages.chat_id -> chats.id`
- `messages.sender_id -> users.id`
- `messages.reply_to_message_id -> messages.id` (self-reference)
- `message_attachments.message_id -> messages.id`
- `calls.chat_id -> chats.id`
- `calls.caller_id -> users.id`
- `calls.callee_id -> users.id`
- `call_ice_candidates.call_id -> calls.id`
- `call_ice_candidates.user_id -> users.id`
- `ai_responses.message_id -> messages.id`
- `ai_responses.bot_user_id -> users.id`

## 4) How Features Map To Tables

- Auth/profile: `users`
- Direct/group/bot conversation containers: `chats`
- Group membership and role management: `chat_members`
- Messages: `messages`
- Image/file sharing: `message_attachments`
- Call signaling and status: `calls`, `call_ice_candidates`
- AI chatbot responses and analytics: `ai_responses`

## 5) Notes

- Direct chats are represented by a `chats` row with `type='direct'` and exactly 2 `chat_members`.
- Group chats are represented by `type='group'` and 2+ `chat_members`.
- A bot chat is represented either as `type='bot'` or a direct chat where `users.is_bot = TRUE`.
- If using Firebase (current prototype), this schema is still useful as your formal database design for documentation and migration to SQL later.

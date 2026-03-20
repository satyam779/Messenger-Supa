# Realtime Messenger (Vercel + Supabase)

This version is set up for:

- Vercel hosting (static frontend + `/api/env` serverless function)
- Supabase Auth (email/password)
- Supabase Postgres (profiles + private messages)
- Supabase Realtime (live updates for new messages and presence changes)

## 1) Create Supabase project

1. Open Supabase dashboard and create a new project.
2. Go to **SQL Editor** and run [supabase/schema.sql](./supabase/schema.sql).
3. Go to **Authentication > Providers > Email**:
   - Keep Email provider enabled.
   - For easiest testing, disable email confirmation.

The app expects:

- usernames in `[a-z0-9_]` and length `3-20`
- message length up to `1000`

## 2) Get Supabase credentials

From **Project Settings > API** copy:

- `Project URL` -> `SUPABASE_URL`
- `anon public key` -> `SUPABASE_ANON_KEY`

## 3) Deploy to Vercel

1. Push this folder to GitHub.
2. Import the repo into Vercel.
3. In Vercel project settings, add environment variables:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
4. Deploy.

No custom build command is required.

## 4) Local development

Because frontend config is read from `/api/env`, run locally with Vercel dev:

```bash
npx vercel dev
```

Create `.env.local` from [.env.example](./.env.example):

```bash
SUPABASE_URL=https://your-project-ref.supabase.co
SUPABASE_ANON_KEY=your-supabase-anon-key
```

Then open the local URL shown by Vercel.

## Project structure

- [public/index.html](./public/index.html) UI
- [public/app.js](./public/app.js) Supabase auth/chat logic
- [api/env.js](./api/env.js) returns public Supabase config from Vercel env vars
- [supabase/schema.sql](./supabase/schema.sql) database schema + RLS + realtime setup

This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Production images

Default-branch CI publishes the production image to GHCR. The public,
build-time `NEXT_PUBLIC_ENABLE_RAG_CHAT` flag comes from the GitHub Actions
repository variable of the same name; it is also passed as a Docker build
argument. For manual builds, pass `--build-arg NEXT_PUBLIC_ENABLE_RAG_CHAT=true`
when chat should be enabled. API keys and other runtime settings stay in the
server-only `.env` file and must never be passed as build arguments.

## Chatbot limits

`app/api/chat/stream/route.ts` enforces these before calling any paid API. The
numbers are in `app/lib/chat-limits.ts`.

- One visitor: 10 questions per 10 minutes and 30 per 24 hours. Kept in memory,
  so a restart clears them.
- One question: 1,000 characters. One conversation: 10 questions and 30,000
  characters. One answer: 4,000 characters, and 4,000 tokens including any
  hidden reasoning. The model stops when the visitor leaves.
- Everybody together: 200 questions per UTC day. `CHAT_DAILY_LIMIT` in the
  runtime environment changes it, and `0` closes the chat. The count is saved in
  the `/data` volume, so it survives restarts and image updates.

A visitor is identified by the last `X-Forwarded-For` entry, which Caddy always
overwrites. This only holds if nothing but Caddy can reach port 3000. Never use
`X-Real-IP` or `Forwarded`: Caddy passes on whatever the visitor sent.

The limits assume a single server process.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.

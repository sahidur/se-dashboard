'use client';

/**
 * Root-layout error boundary (last resort). Same policy as app/error.tsx:
 * a generic message only — no error.message, no digest, no stack. global-error
 * must render its own <html>/<body> because the root layout itself has failed.
 */

export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body>
        <div className="flex min-h-screen flex-col items-center justify-center gap-4 p-8 text-center">
          <h1 className="text-2xl font-semibold text-gray-900">
            Something went wrong
          </h1>
          <p className="max-w-md text-sm text-gray-600">
            An unexpected error occurred. The issue has been logged. Please
            try again — if it keeps happening, contact the administrator.
          </p>
          <button
            onClick={reset}
            className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}

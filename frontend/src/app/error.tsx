'use client';

/**
 * Route-level error boundary. Deliberately renders a GENERIC message:
 * error.message / digest can embed server-side details (query text,
 * filesystem paths, user data) that must never be shown to a user
 * (security assessment: PII + internal paths disclosed on an error page).
 * The real cause is already captured in the server logs and the browser
 * console.
 */

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 p-8 text-center">
      <h1 className="text-2xl font-semibold text-gray-900">
        Something went wrong
      </h1>
      <p className="max-w-md text-sm text-gray-600">
        An unexpected error occurred while loading this page. The issue has
        been logged. Please try again — if it keeps happening, contact the
        administrator.
      </p>
      <button
        onClick={reset}
        className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
      >
        Try again
      </button>
    </div>
  );
}

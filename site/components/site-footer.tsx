import Link from "next/link";
import { repoUrl } from "@/lib/shared";
import { Wordmark } from "./wordmark";

export function SiteFooter() {
  return (
    <footer className="border-t-[3px] border-ink bg-paper">
      <div className="flex flex-col gap-8 px-5 py-10 sm:px-8 md:flex-row md:items-start md:justify-between xl:px-14">
        <div className="max-w-sm">
          <Wordmark />
          <p className="mt-3 text-quiet">
            One queue for every project's CI jobs. Open source under the MIT license, by Thiago M. Dolabella.
          </p>
        </div>
        <nav aria-label="Footer" className="grid grid-cols-2 gap-x-12 gap-y-2 font-semibold sm:grid-cols-3">
          <Link href="/docs/quickstart" className="hover:underline">
            Quickstart
          </Link>
          <Link href="/docs" className="hover:underline">
            Docs
          </Link>
          <Link href="/why" className="hover:underline">
            Why
          </Link>
          <Link href="/changelog" className="hover:underline">
            Changelog
          </Link>
          <a href={repoUrl} className="hover:underline">
            GitHub
          </a>
          <a href={`${repoUrl}/releases`} className="hover:underline">
            Releases
          </a>
          <a href={`${repoUrl}/blob/main/CONTRIBUTING.md`} className="hover:underline">
            Contributing
          </a>
          <a href={`${repoUrl}/security`} className="hover:underline">
            Security
          </a>
          <a href={`${repoUrl}/blob/main/LICENSE`} className="hover:underline">
            License
          </a>
        </nav>
      </div>
    </footer>
  );
}

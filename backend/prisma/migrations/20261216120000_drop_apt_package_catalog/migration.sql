-- PKG-SEARCH-3 — the apt catalog is gone: the Packages tab searches the
-- machine's own apt (package.search). The AptPackage table (Ubuntu noble's
-- index downloaded daily from archive.ubuntu.com, with its generated tsvector
-- column and GIN index) had no other use; DROP TABLE drops its indexes too.
DROP TABLE IF EXISTS "AptPackage";

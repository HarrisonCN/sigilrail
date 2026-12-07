# Experimental offline Admission state index

An offline builder reads a quiescent Admission V2 database in a single
read-only transaction, then replays the original native hybrid signatures,
receipt sequence, migration, and any detached signed seals through the existing
validator. The caller must retain the exact head digest and sequence, migration
digest, roots, and detached archive pins independently. An earlier ancestor is
not an exact head and cannot seed this builder. There is no new history format.

The tree orders the existing owner-bound operation keys as lowercase hex. Each
leaf commits to the key, original sequence and original signed receipt's
digest. A pin commits to the tree root, root identity, migration and head;
derive it by replay and retain it in independent custody. Membership supplies
an authenticated leaf and position. Nonmembership supplies both immediate
authenticated neighbors enclosing the query, or the appropriate boundary
neighbor. Odd tree levels repeat their last node, and the verifier checks the
repetition and exact path length from the pinned count. Leaf, branch and
commitment hash contexts are distinct.

The verifier needs that independent commitment pin; it cannot safely learn the
pin from the proof channel. The result means present or absent **at that one
pinned snapshot**, not current authorization, permission to retry, or proof of
an upstream outcome. The caller is responsible for freshness and for
protecting the proof channel: boundary proofs expose neighboring operation and
receipt digests. Nothing here issues, renews or dispatches an admission. There
is no network API, serving index, pruning, write integration, new capacity,
faster restart claim or change to retention/anchoring requirements. Full
bounded replay still runs when the index is built.

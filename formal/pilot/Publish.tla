---- MODULE Publish ----
EXTENDS Naturals, FiniteSets
CONSTANTS N, Guarded
Actors == 1..N
VARIABLES lock, seen, inside, done
Init == /\ lock = 0 /\ seen = {} /\ inside = {} /\ done = {}
Acquire(i) == /\ lock = 0 /\ i \notin done \cup seen \cup inside
              /\ lock' = i /\ inside' = inside \cup {i} /\ UNCHANGED <<seen, done>>
Crash(i) == /\ i \in inside /\ inside' = inside \ {i}
            /\ done' = done \cup {i} /\ UNCHANGED <<lock, seen>>
SeeStale(i) == /\ lock \in done /\ i \notin done \cup seen \cup inside
               /\ seen' = seen \cup {i} /\ UNCHANGED <<lock, inside, done>>
Reap(i) == /\ i \in seen /\ (~Guarded \/ lock \in done)
           /\ lock' = 0 /\ seen' = seen \ {i} /\ UNCHANGED <<inside, done>>
Release(i) == /\ i \in inside /\ lock' = 0 /\ inside' = inside \ {i}
              /\ done' = done \cup {i} /\ UNCHANGED seen
Next == \/ \E i \in Actors : Acquire(i) \/ Crash(i) \/ SeeStale(i) \/ Reap(i) \/ Release(i)
        \/ UNCHANGED <<lock, seen, inside, done>>
TypeOK == /\ lock \in 0..N /\ seen \subseteq Actors /\ inside \subseteq Actors /\ done \subseteq Actors
Safe == /\ Cardinality(inside) <= 1 /\ \A i \in inside : lock = i
====

---- MODULE Publish ----
EXTENDS Naturals, FiniteSets
CONSTANTS N, Serialize
ASSUME N >= 3 /\ Serialize \in BOOLEAN
Actors == 1..N
VARIABLES lock, pc, guards, seen, aged, published
vars == <<lock, pc, guards, seen, aged, published>>
Inside == {i \in Actors : pc[i] \in {"held", "wrote"}}
Init == /\ lock = 0 /\ pc = [i \in Actors |-> "ready"] /\ guards = {}
        /\ seen = {} /\ aged = FALSE /\ published = {}
\* Each actor makes one attempt on one canonical target. Lock metadata is initialized
\* before Acquire. An incomplete record cannot supply Stale evidence.
Acquire(i) == /\ pc[i] = "ready" /\ i \notin guards /\ lock = 0
              /\ lock' = i /\ pc' = [pc EXCEPT ![i] = "held"] /\ aged' = FALSE
              /\ UNCHANGED <<guards, seen, published>>
Publish(i) == /\ pc[i] = "held" /\ pc' = [pc EXCEPT ![i] = "wrote"]
              /\ published' = published \cup {i} /\ UNCHANGED <<lock, guards, seen, aged>>
Release(i) == /\ i \in Inside /\ lock' = 0 /\ pc' = [pc EXCEPT ![i] = "done"]
              /\ aged' = FALSE /\ UNCHANGED <<guards, seen, published>>
Crash(i) == /\ i \in Inside \cup guards /\ pc[i] # "dead"
            /\ pc' = [pc EXCEPT ![i] = "dead"]
            /\ UNCHANGED <<lock, guards, seen, aged, published>>
\* Missing or corrupt owner metadata never constitutes proof of exit.
Unknown(i) == /\ lock = i /\ pc[i] = "dead" /\ ~aged
              /\ pc' = [pc EXCEPT ![i] = "unknown"]
              /\ UNCHANGED <<lock, guards, seen, aged, published>>
Age(i) == /\ lock = i /\ ~aged /\ aged' = TRUE
          /\ UNCHANGED <<lock, pc, guards, seen, published>>
Guard(i) == /\ pc[i] = "ready" /\ i \notin guards /\ (~Serialize \/ guards = {})
            /\ guards' = guards \cup {i} /\ UNCHANGED <<lock, pc, seen, aged, published>>
Stale(i) == /\ i \in guards /\ pc[i] = "ready" /\ i \notin seen
            /\ aged /\ lock # 0 /\ pc[lock] = "dead"
            /\ seen' = seen \cup {i} /\ UNCHANGED <<lock, pc, guards, aged, published>>
\* unlink uses the previous observation, not a fictitious compare-and-delete.
Reap(i) == /\ i \in seen /\ pc[i] = "ready" /\ lock # 0
           /\ lock' = 0 /\ aged' = FALSE /\ seen' = seen \ {i}
           /\ UNCHANGED <<pc, guards, published>>
Unguard(i) == /\ i \in guards /\ pc[i] = "ready" /\ guards' = guards \ {i}
              /\ seen' = seen \ {i} /\ UNCHANGED <<lock, pc, aged, published>>
Busy(i) == /\ pc[i] = "ready" /\ i \notin guards /\ UNCHANGED vars
Next == \/ \E i \in Actors : Acquire(i) \/ Publish(i) \/ Release(i) \/ Crash(i) \/ Age(i) \/ Unknown(i)
                              \/ Guard(i) \/ Stale(i) \/ Reap(i) \/ Unguard(i) \/ Busy(i)
        \/ /\ \A i \in Actors : pc[i] \in {"done", "dead", "unknown"}
           /\ UNCHANGED vars
TypeOK == /\ pc \in [Actors -> {"ready", "held", "wrote", "done", "dead", "unknown"}]
          /\ lock \in 0..N /\ guards \subseteq Actors /\ seen \subseteq Actors
          /\ aged \in BOOLEAN /\ published \subseteq Actors
Exclusive == /\ Cardinality(Inside) <= 1 /\ \A i \in Inside : lock = i
Ownership == /\ seen \subseteq guards /\ (aged => lock # 0)
             /\ (\A i \in Actors : pc[i] = "unknown" => lock = i)
             /\ \A i \in published : pc[i] \in {"wrote", "done", "dead", "unknown"}
====

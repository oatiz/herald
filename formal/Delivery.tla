---- MODULE Delivery ----
EXTENDS Naturals, FiniteSets
CONSTANTS N, Files, Fence
ASSUME /\ N >= 2 /\ Files >= 2 /\ Fence \in BOOLEAN
Ops == 1..N
Pending == {"armed", "uncertain"}
VARIABLES phase, live, writes, verified, scan, accepted
vars == <<phase, live, writes, verified, scan, accepted>>
Active == {i \in Ops : phase[i] \in Pending}
\* One overlapping root class. Each fresh operation has already passed confirmation
\* and stamp checks. Arm and phase CAS are SQLite transaction boundaries.
Init == /\ phase = [i \in Ops |-> "ready"] /\ live = {} /\ verified = {}
        /\ writes = [i \in Ops |-> 0] /\ scan = {} /\ accepted = {}
Arm(i) == /\ phase[i] = "ready" /\ Active = {}
          /\ phase' = [phase EXCEPT ![i] = "armed"] /\ live' = live \cup {i}
          /\ UNCHANGED <<writes, verified, scan, accepted>>
Blocked(i) == /\ phase[i] = "ready" /\ Active # {} /\ UNCHANGED vars
\* Writer does not re-read the ledger between writes. Do not assume it still owns it.
Write(i) == /\ i \in live /\ writes[i] < Files
            /\ writes' = [writes EXCEPT ![i] = @ + 1]
            /\ UNCHANGED <<phase, live, verified, scan, accepted>>
Verified(i) == /\ i \in live /\ writes[i] = Files /\ i \notin verified
               /\ verified' = verified \cup {i}
               /\ UNCHANGED <<phase, live, writes, scan, accepted>>
Finish(i) == /\ i \in live /\ i \in verified /\ phase[i] = "armed"
             /\ phase' = [phase EXCEPT ![i] = "applied"] /\ live' = live \ {i}
             /\ UNCHANGED <<writes, verified, scan, accepted>>
Crash(i) == /\ i \in live /\ live' = live \ {i}
            /\ UNCHANGED <<phase, writes, verified, scan, accepted>>
Interrupt(i) == /\ i \in live /\ phase[i] = "armed"
                /\ phase' = [phase EXCEPT ![i] = "uncertain"] /\ live' = live \ {i}
                /\ UNCHANGED <<writes, verified, scan, accepted>>
\* View/Refuse also cover an inconclusive PID probe after a crash.
View(i) == /\ phase[i] = "armed" /\ UNCHANGED vars
Refuse(i) == /\ phase[i] = "armed" /\ UNCHANGED vars
Scan(i) == /\ phase[i] \in Pending /\ i \notin scan /\ (~Fence \/ i \notin live)
           /\ scan' = scan \cup {i} /\ UNCHANGED <<phase, live, writes, verified, accepted>>
LoseScan(i) == /\ i \in scan /\ scan' = scan \ {i}
               /\ UNCHANGED <<phase, live, writes, verified, accepted>>
Inspect(i) == /\ i \in scan /\ phase[i] \in Pending
              /\ phase' = [phase EXCEPT ![i] = "uncertain"] /\ scan' = scan \ {i}
              /\ UNCHANGED <<live, writes, verified, accepted>>
Accept(i) == /\ i \in scan /\ phase[i] \in Pending
             /\ phase' = [phase EXCEPT ![i] = "reconciled"] /\ scan' = scan \ {i}
             /\ accepted' = accepted \cup {i} /\ UNCHANGED <<live, writes, verified>>
Next == \/ \E i \in Ops : Arm(i) \/ Blocked(i) \/ Write(i) \/ Verified(i) \/ Finish(i)
                           \/ Crash(i) \/ Interrupt(i) \/ View(i) \/ Refuse(i) \/ Scan(i)
                           \/ LoseScan(i) \/ Inspect(i) \/ Accept(i)
        \/ /\ Active = {} /\ \A i \in Ops : phase[i] # "ready"
           /\ UNCHANGED vars
TypeOK == /\ phase \in [Ops -> Pending \cup {"ready", "applied", "reconciled"}]
          /\ live \subseteq Ops /\ scan \subseteq Ops /\ verified \subseteq Ops
          /\ accepted \subseteq Ops /\ writes \in [Ops -> 0..Files]
Exclusive == /\ Cardinality(Active) <= 1 /\ Cardinality(live) <= 1
             /\ \A i \in live : phase[i] = "armed"
Durable == \A i \in Ops :
    /\ (phase[i] = "applied" => (i \in verified /\ writes[i] = Files))
    /\ (phase[i] = "ready" => writes[i] = 0)
    /\ ((phase[i] = "reconciled") <=> (i \in accepted))
====

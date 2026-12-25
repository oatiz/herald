---- MODULE Delivery ----
EXTENDS Naturals, FiniteSets
CONSTANTS N, Files, Fence
Ops == 1..N
VARIABLES phase, live, writes, scan
vars == <<phase, live, writes, scan>>
Pending == {"armed", "uncertain"}
Active == {i \in Ops : phase[i] \in Pending}
Init == /\ phase = [i \in Ops |-> "ready"]
        /\ live = {}
        /\ writes = [i \in Ops |-> 0]
        /\ scan = {}
Arm(i) == /\ phase[i] = "ready" /\ Active = {}
          /\ phase' = [phase EXCEPT ![i] = "armed"]
          /\ live' = live \cup {i}
          /\ UNCHANGED <<writes, scan>>
Write(i) == /\ i \in live /\ writes[i] < Files
            /\ writes' = [writes EXCEPT ![i] = @ + 1]
            /\ UNCHANGED <<phase, live, scan>>
Crash(i) == /\ i \in live /\ live' = live \ {i}
            /\ UNCHANGED <<phase, writes, scan>>
Finish(i) == /\ i \in live /\ writes[i] = Files /\ phase[i] = "armed"
             /\ phase' = [phase EXCEPT ![i] = "applied"]
             /\ live' = live \ {i} /\ UNCHANGED <<writes, scan>>
Scan(i) == /\ phase[i] \in Pending /\ i \notin scan
           /\ (~Fence \/ i \notin live)
           /\ scan' = scan \cup {i} /\ UNCHANGED <<phase, live, writes>>
Inspect(i) == /\ i \in scan /\ phase[i] = "armed"
              /\ phase' = [phase EXCEPT ![i] = "uncertain"]
              /\ scan' = scan \ {i} /\ UNCHANGED <<live, writes>>
Accept(i) == /\ i \in scan /\ phase[i] \in Pending
             /\ phase' = [phase EXCEPT ![i] = "reconciled"]
             /\ scan' = scan \ {i} /\ UNCHANGED <<live, writes>>
Next == \/ \E i \in Ops : Arm(i) \/ Write(i) \/ Crash(i) \/ Finish(i) \/ Scan(i) \/ Inspect(i) \/ Accept(i)
        \/ /\ Active = {} /\ \A i \in Ops : phase[i] # "ready"
           /\ UNCHANGED vars
TypeOK == /\ phase \in [Ops -> Pending \cup {"ready", "applied", "reconciled"}]
          /\ live \subseteq Ops /\ scan \subseteq Ops /\ writes \in [Ops -> 0..Files]
Safe == /\ Cardinality(Active) <= 1 /\ Cardinality(live) <= 1
        /\ \A i \in live : phase[i] = "armed"
        /\ \A i \in Ops : phase[i] = "applied" => writes[i] = Files
====

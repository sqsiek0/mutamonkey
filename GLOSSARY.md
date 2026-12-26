# Mutation testing for Monkey C

Terms describing the assessment of whether tests detect deliberately introduced
program changes.

## Language

**Mutant**:
A version of a program with a deliberate change, used to assess the effectiveness
of existing tests.

**Mutation operator**:
A rule that defines the kind of deliberate program change used to create a mutant.

**Mutation catalogue**:
The set of mutation operators available in a given tool version. The initial
set does not rule out adding more operators later.

**Mutation scope**:
The set of locations in an application's own code that are subject to mutation
for the selected device configuration and file selection. It excludes tests,
generated code, and external dependencies.

**Mutation plan**:
A description of the selected files, discovered mutants, and applied exclusions
for the mutation scope. It is created before mutant attempts begin.

**Duplicate mutant**:
A repeated report of the same edit to the same source, with an identical
location, original text, and replacement. Different replacements at the same
location are separate mutants.

**Mutant suppression**:
An explicit decision to exclude a mutant from attempts and the mutation score,
with a recorded reason. It does not mean tests detected the mutation.

**Equivalent mutant**:
A mutant whose change does not affect observable program behavior within the
given scope and configuration. Passing tests alone does not prove equivalence.

**Baseline run**:
An assessment of the unchanged program that serves as the reference for the
mutant assessment.

**Control baseline**:
A repeat run of the unchanged program after a suspected mutant timeout. It
checks whether the original program still passes in the same environment. A
failure invalidates the run.

**Mutant attempt**:
One attempt to build and test a specific mutant. A retry is another attempt for
the same mutant.

**Mutant result**:
One classification of a mutant based on evidence from all its attempts. The
number of attempts does not increase the number of mutants in the summary.

**Test-detected mutant**:
A mutant for which a complete and reliable test result confirms that an
actually executed test failed. A failed assertion or an exception while running
changed code also counts as a failure.

**Detected mutation**:
A mutation detected by a test failure or by a reliably attributed timeout. This
is an aggregate result category.

**Mutant-attributed timeout**:
An execution timeout that can be reliably linked to the change introduced by a
mutant. This result is distinct from a test failure and from an execution
problem with an unknown cause.

**Undetected mutant**:
A mutant for which a complete and reliable result confirms that all expected
tests passed. This result does not prove the change is harmless.

**Inconclusive mutant result**:
A result without enough evidence to classify the mutant reliably. It remains
distinct from a confirmed compilation error and a timeout reliably attributed
to the mutant.

**Test that detects a mutant**:
An actually executed test whose failure detected the mutant. Evidence that the
test body was entered is required: a FAIL result or a test function frame on
the exception stack. A test name printed before a failure is not enough.

**Mutation score**:
The percentage of mutations detected by tests or by a confirmed timeout among
mutants whose test behavior was assessed reliably. It excludes unbuildable
variants, execution problems, and inconclusive results.

**Partial assessment**:
An assessment in which some mutants were not run, remain inconclusive, or could
not be assessed because of tool problems. Its mutation score describes only
the assessed subset.

**Interrupted run**:
A run stopped by SIGINT or SIGTERM. The current attempt is stopped along with
its process tree, and its evidence is retained. A mutant without a final result,
including one with an interrupted attempt, gets the `Pending` state with an
interruption reason. An interrupted baseline or control baseline is not a
failure, so interruption does not invalidate the run. The assessment is
partial, and the exit code is 130.

**Run report**:
A reproducible description of a run built only from its directory: the terminal,
`report.json`, and `report.html` show the same data. The `report` command
recreates it without the SDK, including after an interruption.

**Resolved mutant**:
A selected mutant whose state does not make the assessment partial: it is not
`Pending`, `RuntimeError`, or `Inconclusive`. A started mutant has at least one
attempt; an unstarted mutant is `NotRun(limit)` or selected but has no attempt.

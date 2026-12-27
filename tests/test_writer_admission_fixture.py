import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT=Path(__file__).resolve().parents[1]/"scripts/writer-admission-fixture.py"
SURFACES=["native-tui","ts-cli","ts-service","worker","backup-runner","wal-checkpoint","chain-integrity"]
PROGRAM="""#!/usr/bin/python3
import fcntl,os,sys,time
from pathlib import Path
surface=os.environ["MEMPHIS_WRITER_ADMISSION_SURFACE"]
fd=int(os.environ["MEMPHIS_WRITER_ADMISSION_FD"])
assert os.fstat(fd)
mode=os.environ["MEMPHIS_WRITER_ADMISSION_MODE"]
fcntl.flock(fd,(fcntl.LOCK_SH if mode=="shared" else fcntl.LOCK_EX)|fcntl.LOCK_NB)
root=Path(os.environ["HOME"])
if mode=="shared":
    (root/(surface+".ready")).write_text("held")
    deadline=time.monotonic()+15
    while not (root/(surface+".release")).exists() and time.monotonic()<deadline:
        time.sleep(.02)
    assert (root/(surface+".release")).exists()
print(surface)
"""


class WriterFixture(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix="ogar-writer-fixtures-")
        self.root=Path(self.temp.name)
        os.chmod(self.root,0o700)
        for directory in ("data","data/state","programs"):
            (self.root/directory).mkdir(mode=0o700)
        for name in SURFACES+["quiesce-check"]:
            file=self.root/"programs"/name
            file.write_text(PROGRAM);os.chmod(file,0o500)
    def tearDown(self):
        self.temp.cleanup()
    def cli(self,*args):
        return subprocess.run([sys.executable,str(SCRIPT),"--root",str(self.root),*args],capture_output=True,text=True,timeout=10)
    def test_all_registered_fixture_surfaces_hold_shared_lease_and_quiesce_exclusively(self):
        result=self.cli("enroll-fixture"); self.assertEqual(result.returncode,0,result.stderr)
        for surface in SURFACES:
            with self.subTest(surface=surface):
                child=subprocess.Popen([sys.executable,str(SCRIPT),"--root",str(self.root),"run",surface],
                                       stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
                try:
                    end=time.monotonic()+3
                    while not (self.root/(surface+".ready")).exists() and time.monotonic()<end:
                        time.sleep(.01)
                    self.assertTrue((self.root/(surface+".ready")).exists())
                    blocked=self.cli("quiesce")
                    self.assertEqual(blocked.returncode,75,blocked.stderr)
                    self.assertIn("writer still active",blocked.stderr)
                finally:
                    (self.root/(surface+".release")).write_text("finish")
                    out,err=child.communicate(timeout=5)
                self.assertEqual(child.returncode,0,err)
                self.assertEqual(out.strip(),surface)
                self.assertEqual(self.cli("quiesce").stdout.strip(),"quiesce-check")
    def test_missing_writer_fails_before_enrollment_and_tampered_program_is_refused(self):
        missing=self.root/"programs"/"wal-checkpoint"
        missing.unlink()
        self.assertEqual(self.cli("enroll-fixture").returncode,75)
        self.assertFalse((self.root/"data/state/writer-admission.json").exists())
        self.assertFalse((self.root/"data/state/writers.lock").exists())
        missing.write_text(PROGRAM);os.chmod(missing,0o500)
        self.assertEqual(self.cli("enroll-fixture").returncode,0)
        os.chmod(missing,0o700);missing.write_text(PROGRAM+"\n# tampered");os.chmod(missing,0o500)
        denied=self.cli("run","wal-checkpoint")
        self.assertEqual(denied.returncode,75)
        self.assertIn("digest mismatch",denied.stderr)


if __name__=="__main__": unittest.main(verbosity=2)

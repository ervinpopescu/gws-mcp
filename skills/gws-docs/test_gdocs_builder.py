import os
import pathlib
import sys
import unittest
from unittest.mock import patch


sys.path.insert(0, str(pathlib.Path(__file__).parent))
import gdocs_builder


class GdocsBuilderTests(unittest.TestCase):
    def test_ragged_table_is_rejected_before_clear(self):
        with patch.object(gdocs_builder, "clear_doc") as clear:
            with self.assertRaisesRegex(ValueError, "same number of columns"):
                gdocs_builder.render_markdown(
                    "doc", "| A | B |\n|---|---|\n| only one |"
                )
        clear.assert_not_called()

    def test_utf16_length_counts_as_google_docs_index(self):
        self.assertEqual(gdocs_builder.utf16_length("A😀B"), 4)

    def test_run_gws_caps_output_during_execution(self):
        command = [sys.executable, "-c", "import sys; sys.stdout.write('x' * 100000)"]
        with self.assertRaisesRegex(ValueError, "maximum buffer size"):
            gdocs_builder.run_gws(command, timeout=5, max_output_bytes=1024)

    @unittest.skipIf(os.name == "nt", "process groups are POSIX-specific")
    def test_run_gws_terminates_descendants_when_leader_exits(self):
        command = [
            sys.executable,
            "-c",
            "import subprocess,sys; child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(30)']); print(child.pid, flush=True)",
        ]
        result = gdocs_builder.run_gws(command, timeout=5)
        child_pid = int(result.stdout.strip())
        try:
            os.kill(child_pid, 0)
        except ProcessLookupError:
            return
        if sys.platform == "linux":
            try:
                state = pathlib.Path(f"/proc/{child_pid}/stat").read_text().split()[2]
            except (FileNotFoundError, ProcessLookupError):
                return
            self.assertEqual(state, "Z")
        else:
            self.fail("descendant process is still alive")

    def test_render_restores_previous_document_after_update_failure(self):
        document = {"body": {"content": [{"endIndex": 2}]}}
        with patch.object(gdocs_builder, "read_doc", return_value="old"), \
             patch.object(gdocs_builder, "clear_doc") as clear, \
             patch.object(gdocs_builder, "get_doc", return_value=document), \
             patch.object(gdocs_builder, "execute_batch", side_effect=[RuntimeError("update failed"), {}]) as execute:
            with self.assertRaisesRegex(RuntimeError, "update failed"):
                gdocs_builder.render_markdown("doc", "new")
        self.assertEqual(clear.call_count, 2)
        self.assertGreaterEqual(execute.call_count, 2)
        self.assertIn("old", str(execute.call_args_list))

    def test_table_reader_keeps_all_cell_paragraphs(self):
        document = {
            "body": {
                "content": [
                    {
                        "table": {
                            "tableRows": [
                                {
                                    "tableCells": [
                                        {
                                            "content": [
                                                {"paragraph": {"elements": [{"textRun": {"content": "first\n"}}]}},
                                                {"paragraph": {"elements": [{"textRun": {"content": "second\n"}}]}},
                                            ]
                                        }
                                    ]
                                }
                            ]
                        }
                    }
                ]
            }
        }
        with patch.object(gdocs_builder, "get_doc", return_value=document):
            output = gdocs_builder.read_doc("doc")
        self.assertIn("first second", output)


if __name__ == "__main__":
    unittest.main()

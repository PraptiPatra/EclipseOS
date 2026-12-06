// Prints the size of every wire struct as JSON. ground/tests/test_link.py compares these
// with the Python mirror (ground/eclipse_link/protocol.py), so a field added on one side
// only is caught immediately.
#include <cstdio>

#include "eclipse/protocol.hpp"

using namespace eclipse;

int main() {
#define S(T) std::printf("%s\"" #T "\": %zu", first ? "" : ", ", sizeof(T)), first = false
  bool first = true;
  std::printf("{");
  S(FrameHeader); S(Hello); S(TaskSpec); S(Window); S(ContextMsg); S(MeasMsg); S(ConfigMsg);
  S(FaultMsg); S(PlanSummary); S(CmdMsg); S(LatencySummary); S(RuntimeMsg); S(EventMsg);
  std::printf("}\n");
  return 0;
}

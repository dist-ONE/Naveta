import json
import networkx as nx
from networkx.readwrite import json_graph

from backend.core.config import CityConfig


def load_graph(config: CityConfig) -> nx.DiGraph:
    graph = nx.DiGraph()
    if not config.graph_path.exists():
        print(f"[{config.city_id}] Graph JSON not found at {config.graph_path}.")
        return graph

    source = json_graph.node_link_graph(json.loads(config.graph_path.read_text(encoding="utf-8")))
    for stop_id, data in source.nodes(data=True):
        graph.add_node(str(stop_id), **data)
    for u, v, data in source.edges(data=True):
        graph.add_edge(str(u), str(v), **data)
    return graph

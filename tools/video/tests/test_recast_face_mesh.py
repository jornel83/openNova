"""Deterministic face geometry tests with synthetic landmarks, no model or video."""
import importlib.util
from math import cos, sin
from pathlib import Path
from types import SimpleNamespace
import unittest

try:
    import numpy as np
    from PIL import Image
except ImportError:
    mesh = None
else:
    script = Path(__file__).resolve().parents[3] / "services/bot/tasks/recast_face_mesh.py"
    spec = importlib.util.spec_from_file_location("recast_face_mesh", script)
    mesh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mesh)


def landmarks(depth=1.):
    points = np.zeros((mesh.POINTS, 3))
    points[mesh.RIGID] = [(20*x, 25*y, 2*depth*(x*x+y*y)) for x in range(-2, 3) for y in range(-2, 3)]
    return points + [70, 90, 0]


@unittest.skipUnless(mesh, "face geometry requires NumPy and Pillow")
class FaceMeshTests(unittest.TestCase):
    def test_topology_accepts_only_closed_triangles_with_distinct_surface_vertices(self):
        def topology(*pairs):
            return mesh.topology([SimpleNamespace(start=a, end=b) for a, b in pairs])

        first = [(0, 1), (1, 2), (2, 0)]
        second = [(1, 467), (467, 2), (2, 1)]
        np.testing.assert_array_equal(topology(*first, *second), [[0, 1, 2], [1, 467, 2]])
        for pairs in [[], first[:2], [*first, (1, 3), (4, 2), (2, 1)],
                      [(1, 1), (1, 3), (3, 1)], [(0, 1), (1, -1), (-1, 0)],
                      [(1, 468), (468, 2), (2, 1)]]:
            with self.subTest(pairs=pairs), self.assertRaises(mesh.Unavailable):
                topology(*pairs)

    def test_face_selection_uses_the_expected_box_and_refuses_ambiguous_people(self):
        target = landmarks()
        box = np.array([30, 40, 80, 100])
        # Ignore iris positions when finding the enclosing face surface.
        target[468:, :2] = [350, 180]
        other = target + [110, 0, 0]
        selected, bounds = mesh.choose_face([other, target], box)
        np.testing.assert_array_equal(selected, target)
        np.testing.assert_array_equal(bounds, box)
        with self.assertRaises(mesh.Lost):
            mesh.choose_face([], box)
        for candidates in [[other], [target, target+[2, 0, 0]], [target[:-1]],
                           [target*.1], [target*[1, 1, 50]], [target+[np.nan, 0, 0]]]:
            with self.subTest(count=len(candidates)), self.assertRaises(mesh.Ambiguous):
                mesh.choose_face(candidates, box)

    def test_3d_yaw_preserves_scale_while_roll_moves_labels_about_the_face_center(self):
        yaw, roll, scale = .4, -.25, 1.1
        turn = np.array([[cos(yaw), 0, -sin(yaw)], [0, 1, 0], [sin(yaw), 0, cos(yaw)]])
        tilt = np.array([[cos(roll), sin(roll), 0], [-sin(roll), cos(roll), 0], [0, 0, 1]])
        first = landmarks()
        center = first[mesh.RIGID].mean(0)
        current = scale*(first-center) @ turn @ tilt + center + [7, -4, 11]
        current[468:] += [20, 12, -6]
        factor, offset = mesh.pose(first, current)
        self.assertAlmostEqual(factor, scale*complex(cos(roll), sin(roll)))
        self.assertAlmostEqual(factor*complex(*center[:2])+offset, 77+86j)

    def test_planar_yaw_and_negligible_depth_noise_are_not_reflections(self):
        flat = landmarks(0)
        yaw = .12
        turn = np.array([[cos(yaw), 0, -sin(yaw)], [0, 1, 0], [sin(yaw), 0, cos(yaw)]])
        center = flat[mesh.RIGID].mean(0)
        for first, current in [(flat, (flat-center) @ turn + center), (landmarks(1e-6), landmarks(-1e-6))]:
            factor, offset = mesh.pose(first, current)
            self.assertAlmostEqual(factor, 1+0j)
            self.assertAlmostEqual(offset, 0j)

    def test_pose_rejects_degenerate_geometry_mirrors_extreme_scale_and_outliers(self):
        first = landmarks()
        outlier = first.copy()
        outlier[mesh.RIGID[0], 0] += 300
        distorted = first.copy()
        distorted[mesh.RIGID[::2], 0] += 90
        for current in [first*[1, 0, 0], first*[-1, 1, 1], first*.5, first*1.7, outlier, distorted]:
            with self.assertRaises(mesh.Lost):
                mesh.pose(first, current)

    def test_binding_uses_interpolated_depth_and_keeps_barycentric_position(self):
        xy = np.array([[10, 10, 0], [50, 10, 0], [10, 50, 0]], dtype=float)
        points = np.vstack([xy, xy, xy])
        points[3:6, 2] = [-10, 1, 1]
        points[6:, 2] = -20  # A nearer but back-facing surface.
        triangles = np.array([[0, 1, 2], [3, 4, 5], [6, 8, 7]])
        surface = mesh.Surface(points, triangles)
        ids, weights = surface.bind(np.array([20, 20]))
        np.testing.assert_array_equal(ids, [3, 4, 5])
        np.testing.assert_allclose(weights, [.5, .25, .25])
        moved = points.copy()
        moved[4, 0] += 8
        np.testing.assert_allclose(weights @ moved[ids, :2], [22, 20])
        # The two forward-facing surfaces swap depth near the second vertex.
        near_edge, _ = surface.bind(np.array([48, 11]))
        np.testing.assert_array_equal(near_edge, [0, 1, 2])
        self.assertIsNone(surface.bind(np.array([42, 42])))

    def test_draw_stays_on_the_selected_patch_and_culls_reversed_or_collapsed_facets(self):
        points = np.array([[8, 8, 0], [28, 8, 1], [8, 28, 2], [60, 8, 0], [80, 8, 1], [60, 28, 2]])
        triangles = np.array([[0, 1, 2], [3, 4, 5]])
        surface = mesh.Surface(points, triangles)
        selected = surface.select(np.array([[30, 30], [4, 4]]))
        np.testing.assert_array_equal(selected, [[0, 1, 2]])
        with self.assertRaises(mesh.Lost):
            surface.select(np.array([[35, 0], [45, 35]]))
        canvas = Image.new("RGB", (96, 64))
        self.assertTrue(surface.draw(canvas, points, selected, 2, (255, 0, 0), .7, [0, 16]))
        rgb = np.asarray(canvas)
        self.assertGreater(rgb[20:49, :32, 0].max(), 0)
        self.assertFalse(rgb[:, 48:].any() or rgb[:16].any() or rgb[:, :, 1:].any())
        for current in [points[[0, 2, 1, 3, 4, 5]], points[[0, 1, 1, 3, 4, 5]], points+[96, 0, 0]]:
            blank = Image.new("RGB", canvas.size)
            self.assertFalse(surface.draw(blank, current, selected, 2, (255, 0, 0), 1, [0, 0]))
            self.assertIsNone(blank.getbbox())


if __name__ == "__main__":
    unittest.main()

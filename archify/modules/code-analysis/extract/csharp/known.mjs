// Well-known type names of common external namespaces. Used only to decide
// whether an otherwise unbound name may fall back to a type in an assembly the
// referencing assembly does not reference: when the file imports one of these
// namespaces and the name is listed, the external type is the likely target.
const list = words => new Set(words.split(/\s+/).filter(Boolean));
export const KNOWN_EXTERNAL = new Map([
  ['UnityEngine', list(`Application AnimationCurve Animator AudioClip AudioSource Bounds Camera Collider Collision Color Color32
    Component Coroutine Debug Event EventType GameObject Gizmos GL GUI GUIContent GUILayout GUIStyle GUIUtility Gradient Graphics
    Input KeyCode Keyframe LayerMask Light Material Mathf Matrix4x4 Mesh MeshFilter MeshRenderer MonoBehaviour Object Physics
    Plane PlayerPrefs Quaternion Random Ray RaycastHit Rect RectInt RectTransform Renderer RenderTexture Resources Rigidbody
    ScriptableObject Screen Shader Sprite SpriteRenderer SystemInfo Texture Texture2D Time Touch Transform Vector2 Vector2Int
    Vector3 Vector3Int Vector4 WaitForSeconds WaitForEndOfFrame YieldInstruction SerializeField HideInInspector Header Tooltip
    Range Space TextArea RequireComponent ExecuteInEditMode ExecuteAlways DisallowMultipleComponent AddComponentMenu
    CreateAssetMenu ContextMenu ContextMenuItem`)],
  ['UnityEditor', list(`AssetDatabase AssetImporter BuildPipeline BuildTarget CustomEditor CustomPropertyDrawer Editor
    EditorApplication EditorGUI EditorGUILayout EditorGUIUtility EditorPrefs EditorStyles EditorUtility EditorWindow
    Handles HandleUtility MenuItem PrefabUtility PropertyDrawer Selection SerializedObject SerializedProperty Undo`)],
  ['UnityEngine.UI', list('Button Image Text Toggle Slider Scrollbar ScrollRect InputField Dropdown Graphic Selectable LayoutElement')],
  ['System', list(`Action Activator Array ArgumentException ArgumentNullException Attribute BitConverter Buffer Console Convert
    DateTime Delegate Enum Environment EventArgs EventHandler Exception Func GC Guid IComparable IDisposable IEquatable
    IntPtr InvalidOperationException Lazy Math MathF NotImplementedException NotSupportedException Nullable Object Random
    Serializable SerializableAttribute String StringComparison TimeSpan Tuple Type Uri ValueTuple Version WeakReference`)],
  ['System.Collections.Generic', list('Comparer Dictionary EqualityComparer HashSet ICollection IComparer IDictionary IEnumerable IEnumerator IEqualityComparer IList IReadOnlyList KeyValuePair LinkedList List Queue SortedDictionary SortedList Stack')],
  ['System.IO', list('BinaryReader BinaryWriter Directory DirectoryInfo File FileInfo FileMode FileStream MemoryStream Path Stream StreamReader StreamWriter')],
  ['System.Text', list('Encoding StringBuilder')],
  ['System.Diagnostics', list('Conditional ConditionalAttribute Debug Debugger Process ProcessStartInfo Stopwatch StackFrame StackTrace Trace')],
]);
